/**
 * Auditoría + reparación de saldos de pedidos a proveedor y sus grupos de pago.
 *
 * - Recalcula total real = suma de líneas (qty × precio − desc + IVA)
 * - Abonos válidos = filas completed (no se borra el historial)
 * - Saldo = max(0, total − abonado)
 * - Persiste packAmount de grupos order_group con ese total vivo
 *
 * Uso:
 *   node scripts/recalc-supplier-order-groups.js            # dry-run pedidos por defecto
 *   node scripts/recalc-supplier-order-groups.js --apply    # escribe BD
 *   node scripts/recalc-supplier-order-groups.js 118 131 122 132 126 --apply
 *   node scripts/recalc-supplier-order-groups.js --supplier="Liss Troya" --apply
 */
import "dotenv/config";
import "../src/database/registerEdDeliModels.js";
import { Op } from "sequelize";
import { sequelize } from "../src/database/connection.js";
import {
  Supplier,
  SupplierOrder,
  SupplierOrderItem,
} from "../src/models/Orders.js";
import { SupplierPack, SupplierPackItem } from "../src/models/Finance.js";
import {
  orderItemsTotal,
  orderLineTotal,
  paidByOrderIds,
  orderFinancials,
  syncOrderPaidFlag,
  memberOrderIdsOfPack,
  persistLiveOrderGroup,
  round2,
} from "../src/utils/supplierOrderGroupFinance.js";

const DEFAULT_ORDER_IDS = [118, 131, 122, 132, 126];

function parseArgs(argv) {
  const apply = argv.includes("--apply");
  let supplierName = null;
  const orderIds = [];
  for (const a of argv) {
    if (a === "--apply" || a === "--dry-run") continue;
    if (a.startsWith("--supplier=")) {
      supplierName = a.slice("--supplier=".length).trim();
      continue;
    }
    const n = Number(a);
    if (Number.isFinite(n) && n > 0) orderIds.push(n);
  }
  return {
    apply,
    supplierName,
    orderIds: orderIds.length ? [...new Set(orderIds)] : DEFAULT_ORDER_IDS,
  };
}

function money(n) {
  return `$${round2(n).toFixed(2)}`;
}

async function resolveOrderIds({ orderIds, supplierName }) {
  if (supplierName) {
    const suppliers = await Supplier.findAll({
      where: { name: { [Op.like]: `%${supplierName}%` } },
      attributes: ["id", "name"],
    });
    if (!suppliers.length) {
      throw new Error(`No se encontró proveedor que coincida con «${supplierName}»`);
    }
    console.log(
      "Proveedores:",
      suppliers.map((s) => `#${s.id} ${s.name}`).join(", "),
    );
    const orders = await SupplierOrder.findAll({
      where: {
        supplierId: { [Op.in]: suppliers.map((s) => s.id) },
        status: { [Op.ne]: "cancelado" },
      },
      attributes: ["id"],
    });
    return orders.map((o) => Number(o.id));
  }
  return orderIds;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await sequelize.authenticate();
  console.log("BD:", process.env.DB_NAME || "(default)");
  console.log(opts.apply ? "MODO: APPLY (escribe)" : "MODO: DRY-RUN (solo lectura)");

  const ids = await resolveOrderIds(opts);
  if (!ids.length) {
    console.log("Sin pedidos que auditar.");
    process.exit(0);
  }
  console.log("Pedidos:", ids.map((id) => `#${id}`).join(", "));

  const orders = await SupplierOrder.findAll({
    where: { id: { [Op.in]: ids } },
    include: [
      { model: Supplier, as: "ERP_supplier", attributes: ["id", "name"] },
      { model: SupplierOrderItem, as: "ERP_supplier_order_items" },
    ],
    order: [["id", "ASC"]],
  });

  const paidMap = await paidByOrderIds(ids);
  let sumTotal = 0;
  let sumPaid = 0;
  let sumRemaining = 0;

  console.log("\n=== Pedidos (total real − abonos) ===");
  for (const o of orders) {
    const items = o.ERP_supplier_order_items || [];
    const fin = orderFinancials(o, paidMap.get(Number(o.id)) || 0);
    sumTotal = round2(sumTotal + fin.total);
    sumPaid = round2(sumPaid + fin.paid);
    sumRemaining = round2(sumRemaining + fin.remaining);

    console.log(
      `\n#${o.id} · ${o.ERP_supplier?.name || "?"} · status=${o.status}` +
        ` · received=${o.receivedAt ? "sí" : "no"} · paidAt=${o.paidAt ? "sí" : "no"}`,
    );
    console.log(
      `  Total ${money(fin.total)} | Abonado ${money(fin.paid)} | Saldo ${money(fin.remaining)}`,
    );
    for (const it of items) {
      console.log(
        `    · ítem #${it.id}: qty=${it.quantity} × ${money(it.unitPrice)}` +
          (Number(it.discount) > 0 ? ` −desc ${money(it.discount)}` : "") +
          (Number(it.taxRate) > 0 ? ` +IVA ${it.taxRate}%` : "") +
          ` = ${money(orderLineTotal(it))}`,
      );
    }
  }

  console.log("\n=== Suma de pedidos auditados ===");
  console.log(
    `  Total ${money(sumTotal)} | Abonado ${money(sumPaid)} | Saldo ${money(sumRemaining)}`,
  );

  const packs = await SupplierPack.findAll({
    where: { kind: "order_group", status: { [Op.ne]: "cancelled" } },
    include: [{ model: SupplierPackItem, as: "items" }],
  });

  const related = packs.filter((p) => {
    const members = memberOrderIdsOfPack(p);
    return ids.some((id) => members.includes(id));
  });

  console.log(`\n=== Grupos de pago relacionados (${related.length}) ===`);
  for (const pack of related) {
    const members = memberOrderIdsOfPack(pack);
    const frozen = round2(pack.packAmount);
    let liveTotal = 0;
    let livePaid = 0;
    let liveRem = 0;
    for (const oid of members) {
      const o = orders.find((x) => Number(x.id) === oid);
      if (o) {
        const fin = orderFinancials(o, paidMap.get(oid) || 0);
        liveTotal = round2(liveTotal + fin.total);
        livePaid = round2(livePaid + fin.paid);
        liveRem = round2(liveRem + fin.remaining);
      } else {
        const full = await SupplierOrder.findByPk(oid, {
          include: [{ model: SupplierOrderItem, as: "ERP_supplier_order_items" }],
        });
        if (!full || full.status === "cancelado") continue;
        const pmap = await paidByOrderIds([oid]);
        const fin = orderFinancials(full, pmap.get(oid) || 0);
        liveTotal = round2(liveTotal + fin.total);
        livePaid = round2(livePaid + fin.paid);
        liveRem = round2(liveRem + fin.remaining);
      }
    }
    const drift = round2(liveTotal - frozen);
    console.log(
      `\nGrupo #${pack.id} «${pack.concept}» · miembros ${members.map((m) => `#${m}`).join(", ")}`,
    );
    console.log(
      `  packAmount congelado ${money(frozen)} → total vivo ${money(liveTotal)}` +
        (Math.abs(drift) > 0.009 ? `  ⚠ desfase ${money(drift)}` : "  ✓"),
    );
    console.log(
      `  Abonado vivo ${money(livePaid)} | Saldo vivo ${money(liveRem)}`,
    );
  }

  if (!opts.apply) {
    console.log(
      "\nDry-run OK. Para persistir: node scripts/recalc-supplier-order-groups.js --apply",
    );
    process.exit(0);
  }

  await sequelize.transaction(async (t) => {
    for (const o of orders) {
      const items = o.ERP_supplier_order_items || [];
      const total = orderItemsTotal(items);
      const paid = paidMap.get(Number(o.id)) || 0;
      await syncOrderPaidFlag(o, total, paid, o.paymentMethod, o.paidAt, t);
    }
    for (const pack of related) {
      const fin = await persistLiveOrderGroup(pack, t);
      console.log(
        `  ✓ Grupo #${pack.id} persistido: total=${money(fin.total)} saldo=${money(fin.remaining)}`,
      );
    }
  });

  console.log("\nReparación aplicada. Los abonos históricos no se modificaron.");
  process.exit(0);
}

main().catch((err) => {
  console.error("❌", err?.message || err);
  process.exit(1);
});
