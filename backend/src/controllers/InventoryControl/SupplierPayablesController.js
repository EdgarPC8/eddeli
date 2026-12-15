/**
 * Cuentas por pagar a proveedores: abonos parciales ligados a pedidos.
 */
import { Op } from "sequelize";
import { sequelize } from "../../database/connection.js";
import { getHeaderToken, verifyJWT } from "../../libs/jwt.js";
import { toAppDateTime, nowApp, toAppDayKey } from "../../utils/appDateTime.js";
import {
  Supplier,
  SupplierOrder,
  SupplierOrderItem,
} from "../../models/Orders.js";
import { InventoryProduct } from "../../models/Inventory.js";
import { Expense, SupplierOrderPayment, SupplierPack, SupplierPackItem } from "../../models/Finance.js";
import { notifyOk, notifyFail } from "../../services/notifyRaptorSolutions.js";
import {
  ensurePaymentScheduleSchema,
  loadSupplierInstallmentsMap,
  attachInstallmentsToRows,
} from "../../services/orderPaymentScheduleService.js";
import { resolveSupplierOrderPayDate } from "../../utils/supplierOrderFinanceUtils.js";
import {
  orderLineTotal,
  orderItemsTotal,
  memberOrderIdsOfPack,
  syncOrderPaidFlag,
  liveOrderGroupFinancials,
  computeOrderGroupsFinancialsMap,
  persistLiveOrderGroup,
  syncSupplierOrderGroupsForOrderIds,
} from "../../utils/supplierOrderGroupFinance.js";

const toNum = (v, d = 0) => {
  const n = Number(v ?? d);
  return Number.isFinite(n) ? n : d;
};

const round2 = (n) => Math.round((toNum(n) + Number.EPSILON) * 100) / 100;
const round4 = (n) => Math.round((toNum(n) + Number.EPSILON) * 10000) / 10000;

const orderTotal = orderItemsTotal;

function isoDateOnly(v) {
  return toAppDayKey(v);
}

/** DateTime completo (ISO) para campos con hora en BD. */
function isoDateTime(v) {
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/** Día civil del pedido en zona app (YYYY-MM-DD), no UTC crudo. */
function orderDayKey(v) {
  return toAppDayKey(v) || null;
}

let schemaReady = false;

/** Asegura tablas de pacas + columna supplierPackId sin usar sync({ alter }) (rompe FKs en MySQL). */
async function ensureSupplierPayablesSchema() {
  if (schemaReady) return;
  try {
    await SupplierPack.sync();
    await SupplierPackItem.sync();
    await SupplierOrderPayment.sync();

    const [cols] = await sequelize.query(
      `SHOW COLUMNS FROM \`ERP_finance_supplier_order_payments\` LIKE 'supplierPackId'`
    );
    if (!Array.isArray(cols) || cols.length === 0) {
      await sequelize.query(
        `ALTER TABLE \`ERP_finance_supplier_order_payments\`
         ADD COLUMN \`supplierPackId\` INT NULL
         COMMENT 'Paca/cartón de compra (opcional)'
         AFTER \`supplierId\``
      );
    }

    const [prevCols] = await sequelize.query(
      `SHOW COLUMNS FROM \`ERP_finance_supplier_pack_items\` LIKE 'previousUnitPrice'`
    );
    if (!Array.isArray(prevCols) || prevCols.length === 0) {
      await sequelize.query(
        `ALTER TABLE \`ERP_finance_supplier_pack_items\`
         ADD COLUMN \`previousUnitPrice\` DECIMAL(10,4) NULL
         COMMENT 'Precio unitario antes de armar la paca'`
      );
    }

    const [kindCols] = await sequelize.query(
      `SHOW COLUMNS FROM \`ERP_finance_supplier_packs\` LIKE 'kind'`
    );
    if (!Array.isArray(kindCols) || kindCols.length === 0) {
      await sequelize.query(
        `ALTER TABLE \`ERP_finance_supplier_packs\`
         ADD COLUMN \`kind\` ENUM('carton','order_group') NOT NULL DEFAULT 'carton'
         COMMENT 'carton=paca; order_group=grupo de pago por pedidos'`
      );
    }

    const [memberCols] = await sequelize.query(
      `SHOW COLUMNS FROM \`ERP_finance_supplier_packs\` LIKE 'memberOrderIds'`
    );
    if (!Array.isArray(memberCols) || memberCols.length === 0) {
      await sequelize.query(
        `ALTER TABLE \`ERP_finance_supplier_packs\`
         ADD COLUMN \`memberOrderIds\` TEXT NULL
         COMMENT 'JSON de orderIds del grupo de pago'`
      );
    }

    // Columna del modelo SupplierOrder; sin esto el workbench rompe con ER_BAD_FIELD_ERROR.
    const [invoiceCols] = await sequelize.query(
      `SHOW COLUMNS FROM \`ERP_supplier_orders\` LIKE 'invoiceNumber'`
    );
    if (!Array.isArray(invoiceCols) || invoiceCols.length === 0) {
      await sequelize.query(
        `ALTER TABLE \`ERP_supplier_orders\`
         ADD COLUMN \`invoiceNumber\` VARCHAR(80) NULL`
      );
    }

    const [fks] = await sequelize.query(
      `SELECT CONSTRAINT_NAME AS name
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'ERP_finance_supplier_order_payments'
         AND COLUMN_NAME = 'supplierPackId'
         AND REFERENCED_TABLE_NAME IS NOT NULL`
    );
    if (!Array.isArray(fks) || fks.length === 0) {
      try {
        await sequelize.query(
          `ALTER TABLE \`ERP_finance_supplier_order_payments\`
           ADD CONSTRAINT \`ERP_finance_supplier_order_payments_pack_fk\`
           FOREIGN KEY (\`supplierPackId\`)
           REFERENCES \`ERP_finance_supplier_packs\` (\`id\`)
           ON DELETE SET NULL
           ON UPDATE CASCADE`
        );
      } catch (fkErr) {
        // Columna ya usable aunque la FK no se cree (p. ej. permisos / motor).
        console.warn(
          "ensureSupplierPayablesSchema: FK supplierPackId no creada:",
          fkErr?.original?.sqlMessage || fkErr?.message || fkErr
        );
      }
    }

    schemaReady = true;
  } catch (error) {
    console.error("ensureSupplierPayablesSchema:", error);
    throw error;
  }
}

const orderIncludes = [
  { model: Supplier, as: "ERP_supplier" },
  {
    model: SupplierOrderItem,
    as: "ERP_supplier_order_items",
    include: [{ model: InventoryProduct, as: "ERP_inventory_product", attributes: ["id", "name"] }],
  },
];

async function paidSumForOrder(orderId, transaction) {
  const rows = await SupplierOrderPayment.findAll({
    where: { supplierOrderId: orderId, status: "completed" },
    attributes: ["amount"],
    transaction,
  });
  return round2(rows.reduce((s, r) => s + toNum(r.amount), 0));
}

/**
 * Recalcula el Expense compartido (cuando varias cuotas apuntan al mismo expenseId)
 * tras editar o eliminar uno de sus SupplierOrderPayment.
 */
async function syncSharedExpenseForPayment(expenseId, { transaction, dateIfSingle = null } = {}) {
  if (!expenseId) return;
  const siblings = await SupplierOrderPayment.findAll({
    where: { expenseId },
    attributes: ["id", "amount", "status"],
    transaction,
  });
  if (siblings.length === 0) {
    await Expense.destroy({ where: { id: expenseId }, transaction });
    return;
  }
  const expense = await Expense.findByPk(expenseId, { transaction });
  if (!expense) return;
  const completedSum = round2(
    siblings
      .filter((r) => r.status === "completed")
      .reduce((s, r) => s + toNum(r.amount), 0)
  );
  if (completedSum > 0.009) {
    expense.amount = completedSum;
    expense.status = "paid";
  } else {
    expense.status = "pending";
  }
  if (siblings.length === 1 && dateIfSingle) {
    expense.date = dateIfSingle;
  }
  await expense.save({ transaction });
}

/**
 * Reparte un monto `amount` proporcionalmente a `share` sin superar el `remaining` de cada pedido
 * y reasignando el remanente para no perder centavos ni crear sobregiros.
 * (Usado en pacas/cartón: el valor de la paca sí se desglosa por líneas.)
 */
function allocateAmountAcrossOrders(amount, entries = []) {
  const valid = entries.filter((e) => toNum(e.share) > 0 && toNum(e.remaining) > 0.009);
  const shareSum = round2(valid.reduce((s, e) => s + toNum(e.share), 0));
  if (!valid.length || !(shareSum > 0)) return [];

  const assigned = valid.map((e) => ({
    orderId: Number(e.orderId),
    remaining: round2(e.remaining),
    amount: 0,
  }));

  let running = 0;
  for (let i = 0; i < valid.length; i++) {
    const isLast = i === valid.length - 1;
    let part = isLast
      ? round2(amount - running)
      : round2((amount * toNum(valid[i].share)) / shareSum);
    part = Math.max(0, Math.min(part, assigned[i].remaining));
    assigned[i].amount = part;
    running = round2(running + part);
  }

  let leftover = round2(amount - running);
  if (leftover > 0.009) {
    for (const row of assigned) {
      if (leftover <= 0.009) break;
      const room = round2(row.remaining - row.amount);
      if (room <= 0.009) continue;
      const add = round2(Math.min(room, leftover));
      row.amount = round2(row.amount + add);
      leftover = round2(leftover - add);
    }
  }

  return assigned.filter((r) => r.amount > 0.009);
}

/**
 * Abono a grupo de pedidos: cascada (FIFO por id).
 * No reparte el monto a todos a la vez; llena el primer pedido con saldo y solo
 * pasa al siguiente si sobra. Así un abono de p.ej. $39 queda en 1 fila, no N.
 */
function allocateAmountWaterfall(amount, entries = []) {
  const valid = entries
    .filter((e) => toNum(e.remaining) > 0.009)
    .slice()
    .sort((a, b) => Number(a.orderId) - Number(b.orderId));
  if (!valid.length || !(amount > 0)) return [];

  let left = round2(amount);
  const out = [];
  for (const e of valid) {
    if (left <= 0.009) break;
    const take = round2(Math.min(left, toNum(e.remaining)));
    if (take > 0.009) {
      out.push({ orderId: Number(e.orderId), amount: take });
      left = round2(left - take);
    }
  }
  return out;
}

/**
 * Cascada priorizando un pedido (p. ej. abono a un pedido del grupo con excedente):
 * primero llena `preferOrderId`, luego el resto por id.
 */
function allocateAmountWaterfallPrefer(amount, entries = [], preferOrderId = null) {
  const prefer = Number(preferOrderId);
  const valid = entries.filter((e) => toNum(e.remaining) > 0.009);
  if (!valid.length || !(amount > 0)) return [];
  const preferred = valid.filter((e) => Number(e.orderId) === prefer);
  const rest = valid
    .filter((e) => Number(e.orderId) !== prefer)
    .slice()
    .sort((a, b) => Number(a.orderId) - Number(b.orderId));
  return allocateAmountWaterfall(amount, [...preferred, ...rest]);
}

async function findOpenOrderGroupForOrder(orderId, supplierId, transaction) {
  const packs = await SupplierPack.findAll({
    where: {
      supplierId: Number(supplierId),
      kind: "order_group",
      status: { [Op.ne]: "cancelled" },
    },
    include: [{ model: SupplierPackItem, as: "items" }],
    transaction,
  });
  const oid = Number(orderId);
  for (const pack of packs) {
    const members = memberOrderIdsOfPack(pack);
    if (!members.includes(oid)) continue;
    const fin = await liveOrderGroupFinancials(pack, { transaction });
    if (fin.remaining > 0.009) return { pack, fin, memberIds: members };
  }
  return null;
}

async function loadPacksForWorkbench() {
  const packs = await SupplierPack.findAll({
    where: { status: { [Op.ne]: "cancelled" } },
    include: [
      {
        model: SupplierPackItem,
        as: "items",
        include: [
          {
            model: SupplierOrderItem,
            as: "orderItem",
            include: [
              {
                model: InventoryProduct,
                as: "ERP_inventory_product",
                attributes: ["id", "name"],
              },
            ],
          },
        ],
      },
    ],
    order: [["id", "DESC"]],
  });

  const [packPayments, liveGroupsMap] = await Promise.all([
    SupplierOrderPayment.findAll({
      where: {
        supplierPackId: { [Op.ne]: null },
        status: "completed",
      },
      attributes: ["supplierPackId", "amount"],
    }),
    computeOrderGroupsFinancialsMap(packs),
  ]);

  const paidByPack = new Map();
  for (const p of packPayments) {
    const pid = Number(p.supplierPackId);
    paidByPack.set(pid, round2((paidByPack.get(pid) || 0) + toNum(p.amount)));
  }

  return packs.map((pack) => {
    const pid = Number(pack.id);
    const isOrderGroup = pack.kind === "order_group";
    const packPaidOnly = toNum(paidByPack.get(pid) || 0);

    if (isOrderGroup) {
      const live = liveGroupsMap.get(pid) || {
        memberIds: memberOrderIdsOfPack(pack),
        total: 0,
        paid: 0,
        remaining: 0,
        liveItems: [],
      };
      const status =
        live.remaining <= 0.009 && live.total > 0.009
          ? "closed"
          : pack.status === "closed" && live.remaining > 0.009
            ? "open"
            : pack.status;
      return {
        id: pack.id,
        supplierId: pack.supplierId,
        concept: pack.concept,
        kind: "order_group",
        packAmount: live.total,
        paidAmount: live.paid,
        packPaidAmount: packPaidOnly,
        remainingAmount: live.remaining,
        status,
        items: live.liveItems,
        orderIds: live.memberIds,
      };
    }

    const items = (pack.items || []).map((row) => {
      const oi = row.orderItem;
      return {
        id: row.id,
        supplierOrderItemId: row.supplierOrderItemId,
        supplierOrderId: row.supplierOrderId,
        quantity: toNum(row.quantity),
        allocatedUnitPrice: toNum(row.allocatedUnitPrice),
        allocatedLineTotal: toNum(row.allocatedLineTotal),
        previousUnitPrice:
          row.previousUnitPrice != null ? toNum(row.previousUnitPrice) : null,
        product:
          oi?.ERP_inventory_product?.name ||
          oi?.productName ||
          "(sin nombre)",
        productId: oi?.productId ?? null,
      };
    });
    const packAmount = toNum(pack.packAmount);
    const paidAmount = packPaidOnly;
    const remainingAmount = round2(Math.max(0, packAmount - paidAmount));
    return {
      id: pack.id,
      supplierId: pack.supplierId,
      concept: pack.concept,
      kind: "carton",
      packAmount,
      paidAmount,
      packPaidAmount: packPaidOnly,
      remainingAmount,
      status: remainingAmount <= 0.009 ? "closed" : pack.status,
      items,
      orderIds: memberOrderIdsOfPack(pack),
    };
  });
}

export const getSupplierPayablesWorkbench = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const [suppliers, orders, payments, packs] = await Promise.all([
      Supplier.findAll({
        attributes: ["id", "name", "phone", "email"],
        order: [["name", "ASC"]],
      }),
      SupplierOrder.findAll({
        where: { status: { [Op.ne]: "cancelado" } },
        include: orderIncludes,
        order: [["date", "DESC"]],
      }),
      SupplierOrderPayment.findAll({
        attributes: [
          "id",
          "supplierOrderId",
          "supplierId",
          "supplierPackId",
          "date",
          "amount",
          "method",
          "note",
          "status",
          "expenseId",
          "createdAt",
        ],
        order: [["date", "DESC"]],
      }),
      loadPacksForWorkbench(),
    ]);

    const itemPackMap = new Map();
    for (const pack of packs) {
      for (const it of pack.items || []) {
        itemPackMap.set(Number(it.supplierOrderItemId), pack.id);
      }
    }

    const paidByOrderId = new Map();
    for (const p of payments) {
      if (p.status !== "completed") continue;
      const oid = Number(p.supplierOrderId);
      paidByOrderId.set(oid, round2((paidByOrderId.get(oid) || 0) + toNum(p.amount)));
    }

    const outOrders = orders.map((o) => {
      const items = o.ERP_supplier_order_items || [];
      const total = orderTotal(items);
      let paid = toNum(paidByOrderId.get(Number(o.id)) || 0);
      // Pedidos marcados pagados a la antigua (sin abonos): tratar como liquidados
      if (o.paidAt && paid <= 0 && total > 0) paid = total;
      const remaining = o.paidAt && paid >= total - 0.009
        ? 0
        : round2(Math.max(0, total - paid));

      return {
        id: o.id,
        supplierId: o.supplierId,
        date: orderDayKey(o.date) || orderDayKey(o.createdAt),
        notes: o.notes || "",
        status: o.status,
        receivedAt: o.receivedAt ? isoDateTime(o.receivedAt) : null,
        paidAt: o.paidAt ? isoDateTime(o.paidAt) : null,
        paymentMethod: o.paymentMethod || null,
        totalAmount: total,
        paidAmount: paid,
        remainingAmount: remaining,
        items: items.map((it) => ({
          id: it.id,
          productId: it.productId,
          product: it.ERP_inventory_product?.name || "(sin nombre)",
          quantity: toNum(it.quantity),
          unitPrice: toNum(it.unitPrice),
          taxRate: toNum(it.taxRate),
          packId: itemPackMap.get(Number(it.id)) || null,
          packKey: it.packKey || null,
          packName: it.packName || null,
          lotCode: it.lotCode || null,
          expiresAt: it.expiresAt ? isoDateOnly(it.expiresAt) : null,
          manufacturedAt: it.manufacturedAt ? isoDateOnly(it.manufacturedAt) : null,
          lineTotal: orderLineTotal(it),
        })),
      };
    });

    await ensurePaymentScheduleSchema();
    const instMap = await loadSupplierInstallmentsMap(outOrders.map((o) => o.id));
    const outOrdersWithCredit = attachInstallmentsToRows(outOrders, instMap);

    const debtBySupplier = new Map();
    for (const o of outOrdersWithCredit) {
      if (o.remainingAmount <= 0) continue;
      debtBySupplier.set(
        o.supplierId,
        round2((debtBySupplier.get(o.supplierId) || 0) + o.remainingAmount)
      );
    }

    const outSuppliers = suppliers
      .map((s) => {
        const suppOrders = outOrdersWithCredit.filter(
          (o) => Number(o.supplierId) === Number(s.id) && toNum(o.remainingAmount) > 0.009
        );
        let best = null;
        let bestAmt = null;
        let count = 0;
        for (const o of suppOrders) {
          if (o.nextCreditDue) {
            count += o.pendingCreditCount || 0;
            if (!best || String(o.nextCreditDue) < String(best)) {
              best = o.nextCreditDue;
              bestAmt = o.nextCreditAmount;
            }
          }
        }
        return {
          id: s.id,
          name: s.name,
          phone: s.phone ?? null,
          email: s.email ?? null,
          debtTotal: toNum(debtBySupplier.get(s.id) || 0),
          nextCreditDue: best,
          nextCreditAmount: bestAmt,
          pendingCreditCount: count,
        };
      })
      .sort((a, b) => {
        const diff = b.debtTotal - a.debtTotal;
        if (diff !== 0) return diff;
        return String(a.name || "").localeCompare(String(b.name || ""), "es");
      });

    const outPayments = payments.map((p) => ({
      id: p.id,
      supplierOrderId: p.supplierOrderId,
      supplierId: p.supplierId,
      supplierPackId: p.supplierPackId ?? null,
      date: isoDateTime(p.date) || isoDateTime(p.createdAt),
      amount: round2(p.amount),
      method: p.method || "efectivo",
      note: p.note || "",
      status: p.status,
      expenseId: p.expenseId,
    }));

    return res.json({
      suppliers: outSuppliers,
      orders: outOrdersWithCredit,
      payments: outPayments,
      packs: packs.filter((p) => p.status !== "cancelled"),
    });
  } catch (error) {
    console.error("getSupplierPayablesWorkbench:", error);
    return res.status(500).json({
      message: "Error cargando cuentas por pagar",
      error: String(error?.message || error),
    });
  }
};

export const paySupplierOrder = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const orderId = Number(req.params.orderId);
    const amount = round2(req.body?.amount);
    const method = String(req.body?.method || "efectivo").trim() || "efectivo";
    const note = req.body?.note != null ? String(req.body.note).trim() : "Abono a proveedor";
    const explicitPayDate = req.body?.date ? toAppDateTime(req.body.date) : null;

    if (!Number.isFinite(orderId) || orderId <= 0) {
      notifyFail("supplier_payable.paid_failed", "Pedido inválido", { req, httpStatus: 400 });
      return res.status(400).json({ message: "Pedido inválido" });
    }
    if (!(amount > 0)) {
      notifyFail("supplier_payable.paid_failed", "El monto del abono debe ser mayor a 0", {
        req,
        httpStatus: 400,
      });
      return res.status(400).json({ message: "El monto del abono debe ser mayor a 0" });
    }

    const result = await sequelize.transaction(async (t) => {
      const order = await SupplierOrder.findByPk(orderId, {
        include: orderIncludes,
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!order) {
        return { status: 404, body: { message: "Pedido no encontrado" } };
      }
      if (order.status === "cancelado") {
        return { status: 400, body: { message: "El pedido está cancelado" } };
      }
      if (order.peerAcceptStatus === "pending_accept") {
        return {
          status: 400,
          body: {
            message: "Este pedido llegó del sistema enlazado: aceptalo y enlazá los productos antes de pagarlo",
          },
        };
      }

      const instMap = await loadSupplierInstallmentsMap([order.id]);
      const firstInstallmentDueDate = (instMap.get(order.id) || [])[0]?.dueDate || null;
      const payDate =
        explicitPayDate ||
        resolveSupplierOrderPayDate({ order, installmentDueDate: firstInstallmentDueDate });

      const total = orderTotal(order.ERP_supplier_order_items || []);
      let paid = await paidSumForOrder(orderId, t);
      if (order.paidAt && paid <= 0 && total > 0) {
        return { status: 400, body: { message: "El pedido ya está marcado como pagado" } };
      }

      const remaining = round2(Math.max(0, total - paid));
      if (remaining <= 0.009) {
        return { status: 400, body: { message: "Este pedido ya no tiene saldo pendiente" } };
      }

      const supplierName = order.ERP_supplier?.name || "Proveedor";
      const groupCtx = await findOpenOrderGroupForOrder(order.id, order.supplierId, t);

      // Pedido en grupo: se puede abonar más que el saldo del pedido;
      // el excedente se reparte en cascada a los otros del mismo grupo.
      if (groupCtx && amount > remaining + 0.009) {
        const groupRem = round2(groupCtx.fin.remaining);
        if (amount > groupRem + 0.009) {
          return {
            status: 400,
            body: {
              message: `El abono ($${amount.toFixed(2)}) supera el saldo del grupo ($${groupRem.toFixed(2)})`,
            },
          };
        }

        const entries = [];
        for (const [oid, oFin] of groupCtx.fin.perOrder.entries()) {
          if (oFin.remaining > 0.009) {
            entries.push({ orderId: oid, remaining: oFin.remaining });
          }
        }
        const allocations = allocateAmountWaterfallPrefer(amount, entries, order.id);
        const totalActuallyPaid = round2(
          allocations.reduce((s, a) => s + toNum(a.amount), 0)
        );
        if (!(totalActuallyPaid > 0.009)) {
          return { status: 400, body: { message: "No se pudo aplicar el abono al grupo" } };
        }

        const expense = await Expense.create(
          {
            date: payDate,
            amount: totalActuallyPaid,
            concept: `Abono pedido #${order.id} (grupo #${groupCtx.pack.id}) — ${supplierName}`,
            category: "Compras",
            referenceType: "supplier_pack_abono",
            referenceId: groupCtx.pack.id,
            counterpartyName: supplierName,
            createdBy: user.accountId,
            status: "paid",
          },
          { transaction: t }
        );

        const paymentIds = [];
        const breakdown = [];
        for (const alloc of allocations) {
          const ord = await SupplierOrder.findByPk(alloc.orderId, {
            include: orderIncludes,
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (!ord) continue;
          const oTotal = orderTotal(ord.ERP_supplier_order_items || []);
          let oPaid = await paidSumForOrder(ord.id, t);
          if (ord.paidAt && oPaid <= 0 && oTotal > 0) oPaid = oTotal;
          const oRem = round2(Math.max(0, oTotal - oPaid));
          const payAmt = round2(Math.min(alloc.amount, oRem));
          if (!(payAmt > 0.009)) continue;

          const payment = await SupplierOrderPayment.create(
            {
              supplierOrderId: ord.id,
              supplierId: order.supplierId,
              supplierPackId: groupCtx.pack.id,
              date: payDate,
              amount: payAmt,
              method,
              note:
                note ||
                (Number(ord.id) === Number(order.id)
                  ? `Abono pedido #${order.id}`
                  : `Abono pedido #${order.id} · excedente → #${ord.id}`),
              status: "completed",
              expenseId: expense.id,
              createdBy: user.accountId,
            },
            { transaction: t }
          );
          paymentIds.push(payment.id);
          const newPaid = round2(oPaid + payAmt);
          const newRem = await syncOrderPaidFlag(ord, oTotal, newPaid, method, payDate, t);
          if (newRem <= 0.009) {
            ord.financeExpenseId = expense.id;
            await ord.save({ transaction: t });
          }
          breakdown.push({
            orderId: ord.id,
            amount: payAmt,
            paidAmount: newPaid,
            remainingAmount: newRem,
          });
        }

        const finAfter = await persistLiveOrderGroup(groupCtx.pack, t);
        const primary = breakdown.find((b) => Number(b.orderId) === Number(order.id));
        return {
          status: 200,
          body: {
            paymentId: paymentIds[0] || null,
            paymentIds,
            orderId: order.id,
            packId: groupCtx.pack.id,
            amount: totalActuallyPaid,
            paidAmount: primary?.paidAmount ?? null,
            remainingAmount: primary?.remainingAmount ?? 0,
            fullyPaid: (primary?.remainingAmount ?? 0) <= 0.009,
            redistributed: true,
            breakdown,
            groupPaidAmount: finAfter.paid,
            groupRemainingAmount: finAfter.remaining,
          },
        };
      }

      if (amount > remaining + 0.009) {
        return {
          status: 400,
          body: {
            message: `El abono ($${amount.toFixed(2)}) supera el saldo ($${remaining.toFixed(2)})`,
          },
        };
      }

      const expense = await Expense.create(
        {
          date: payDate,
          amount,
          concept: `Abono pedido proveedor #${order.id} — ${supplierName}`,
          category: "Compras",
          referenceType: "supplier_order_abono",
          referenceId: order.id,
          counterpartyName: supplierName,
          createdBy: user.accountId,
          status: "paid",
        },
        { transaction: t }
      );

      const payment = await SupplierOrderPayment.create(
        {
          supplierOrderId: order.id,
          supplierId: order.supplierId,
          supplierPackId: groupCtx?.pack?.id || null,
          date: payDate,
          amount,
          method,
          note: note || `Abono pedido #${order.id}`,
          status: "completed",
          expenseId: expense.id,
          createdBy: user.accountId,
        },
        { transaction: t }
      );

      const newPaid = round2(paid + amount);
      const newRemaining = await syncOrderPaidFlag(
        order,
        total,
        newPaid,
        method,
        payDate,
        t
      );
      if (newRemaining <= 0.009) {
        order.financeExpenseId = expense.id;
        await order.save({ transaction: t });
      }
      await syncSupplierOrderGroupsForOrderIds([order.id], t);

      return {
        status: 200,
        body: {
          paymentId: payment.id,
          orderId: order.id,
          amount,
          paidAmount: newPaid,
          remainingAmount: newRemaining,
          fullyPaid: newRemaining <= 0.009,
          redistributed: false,
        },
      };
    });

    if (result.status >= 400) {
      notifyFail("supplier_payable.paid_failed", result.body?.message || "Error registrando abono a proveedor", {
        req,
        httpStatus: result.status,
        extra: { orderId },
      });
    } else {
      notifyOk("supplier_payable.paid", `Abono proveedor #${orderId}`, {
        orderId,
        paymentId: result.body?.paymentId,
        amount: result.body?.amount,
      });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("paySupplierOrder:", error);
    notifyFail("supplier_payable.paid_failed", "Error registrando abono a proveedor", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({
      message: "Error registrando abono a proveedor",
      error: String(error?.message || error),
    });
  }
};

export const updateSupplierOrderPayment = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const paymentId = Number(req.params.paymentId);
    if (!Number.isFinite(paymentId)) {
      notifyFail("supplier_payable.payment_update_failed", "Pago inválido", { req, httpStatus: 400 });
      return res.status(400).json({ message: "Pago inválido" });
    }

    const result = await sequelize.transaction(async (t) => {
      const payment = await SupplierOrderPayment.findByPk(paymentId, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!payment) return { status: 404, body: { message: "Abono no encontrado" } };

      const order = await SupplierOrder.findByPk(payment.supplierOrderId, {
        include: orderIncludes,
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!order) return { status: 404, body: { message: "Pedido no encontrado" } };

      const total = orderTotal(order.ERP_supplier_order_items || []);
      const othersPaid = round2(
        (await paidSumForOrder(order.id, t)) -
          (payment.status === "completed" ? toNum(payment.amount) : 0)
      );

      if (req.body?.amount != null) {
        const amount = round2(req.body.amount);
        if (!(amount > 0)) {
          return { status: 400, body: { message: "Monto inválido" } };
        }
        const remainingCap = round2(Math.max(0, total - othersPaid));
        if (amount > remainingCap + 0.009) {
          return {
            status: 400,
            body: { message: `El monto supera el saldo permitido ($${remainingCap.toFixed(2)})` },
          };
        }
        payment.amount = amount;
      }
      if (req.body?.date) payment.date = toAppDateTime(req.body.date);
      if (req.body?.method != null) payment.method = String(req.body.method).trim() || payment.method;
      if (req.body?.note != null) payment.note = String(req.body.note);
      if (req.body?.status === "completed" || req.body?.status === "cancelled") {
        payment.status = req.body.status;
      }
      await payment.save({ transaction: t });

      if (payment.expenseId) {
        await syncSharedExpenseForPayment(payment.expenseId, {
          transaction: t,
          dateIfSingle: payment.date,
        });
      }

      const paid = await paidSumForOrder(order.id, t);
      await syncOrderPaidFlag(order, total, paid, payment.method, payment.date, t);
      await syncSupplierOrderGroupsForOrderIds([order.id], t);

      return { status: 200, body: { ok: true, paymentId: payment.id } };
    });

    if (result.status >= 400) {
      notifyFail(
        "supplier_payable.payment_update_failed",
        result.body?.message || "Error actualizando abono",
        { req, httpStatus: result.status, extra: { paymentId } },
      );
    } else {
      notifyOk("supplier_payable.payment_updated", `Abono proveedor #${paymentId}`, { paymentId });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("updateSupplierOrderPayment:", error);
    notifyFail("supplier_payable.payment_update_failed", "Error actualizando abono", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({ message: "Error actualizando abono" });
  }
};

export const deleteSupplierOrderPayment = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const paymentId = Number(req.params.paymentId);
    if (!Number.isFinite(paymentId)) {
      notifyFail("supplier_payable.payment_delete_failed", "Pago inválido", { req, httpStatus: 400 });
      return res.status(400).json({ message: "Pago inválido" });
    }

    const result = await sequelize.transaction(async (t) => {
      const payment = await SupplierOrderPayment.findByPk(paymentId, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!payment) return { status: 404, body: { message: "Abono no encontrado" } };

      const expenseId = payment.expenseId;
      // Abono de grupo/paca: borrar todas las filas hermanas del mismo egreso
      // (antes se repartía a cada pedido; en UI se ve como un solo abono).
      let toDelete = [payment];
      if (expenseId && payment.supplierPackId != null) {
        const siblings = await SupplierOrderPayment.findAll({
          where: { expenseId, supplierPackId: payment.supplierPackId },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (siblings.length) toDelete = siblings;
      }

      const orderIds = [
        ...new Set(toDelete.map((p) => Number(p.supplierOrderId)).filter((id) => id > 0)),
      ];

      for (const row of toDelete) {
        await row.destroy({ transaction: t });
      }
      if (expenseId) {
        await syncSharedExpenseForPayment(expenseId, { transaction: t });
      }

      for (const oid of orderIds) {
        const order = await SupplierOrder.findByPk(oid, {
          include: orderIncludes,
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!order) continue;
        const total = orderTotal(order.ERP_supplier_order_items || []);
        const paid = await paidSumForOrder(order.id, t);
        await syncOrderPaidFlag(order, total, paid, null, null, t);
        if (order.financeExpenseId === expenseId) {
          order.financeExpenseId = null;
          await order.save({ transaction: t });
        }
      }
      await syncSupplierOrderGroupsForOrderIds(orderIds, t);

      return { status: 200, body: { ok: true } };
    });

    if (result.status >= 400) {
      notifyFail(
        "supplier_payable.payment_delete_failed",
        result.body?.message || "Error eliminando abono",
        { req, httpStatus: result.status, extra: { paymentId } },
      );
    } else {
      notifyOk("supplier_payable.payment_deleted", `Abono proveedor #${paymentId}`, { paymentId });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("deleteSupplierOrderPayment:", error);
    notifyFail("supplier_payable.payment_delete_failed", "Error eliminando abono", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({ message: "Error eliminando abono" });
  }
};

/**
 * POST /supplier-payables/packs
 * body:
 *  - carton (default): { supplierId, concept, packAmount, itemIds }
 *    Reparte packAmount en unitPrice.
 *  - order_group: { supplierId, concept?, orderIds, packAmount? }
 *    Agrupa pedidos para abonar juntos SIN cambiar precios.
 *    packAmount por defecto = suma de saldos de esos pedidos.
 */
export const createSupplierPack = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const supplierId = Number(req.body?.supplierId);
    const kind =
      String(req.body?.kind || "").trim() === "order_group" ? "order_group" : "carton";
    const defaultConcept =
      kind === "order_group" ? "Grupo de pago" : "Paca / cartón";
    const concept =
      String(req.body?.concept || defaultConcept).trim() || defaultConcept;

    let itemIds = Array.isArray(req.body?.itemIds)
      ? [...new Set(req.body.itemIds.map((id) => Number(id)).filter((id) => id > 0))]
      : [];
    const orderIdsIn = Array.isArray(req.body?.orderIds)
      ? [...new Set(req.body.orderIds.map((id) => Number(id)).filter((id) => id > 0))]
      : [];

    if (!Number.isFinite(supplierId) || supplierId <= 0) {
      return res.status(400).json({ message: "Proveedor inválido" });
    }

    const result = await sequelize.transaction(async (t) => {
      // --- Resolver líneas ---
      let items = [];
      let orderById = new Map();

      if (kind === "order_group") {
        if (orderIdsIn.length < 1) {
          return {
            status: 400,
            body: { message: "Seleccioná al menos un pedido para el grupo" },
          };
        }
        const orders = await SupplierOrder.findAll({
          where: {
            id: { [Op.in]: orderIdsIn },
            supplierId,
            status: { [Op.ne]: "cancelado" },
          },
          include: [
            {
              model: SupplierOrderItem,
              as: "ERP_supplier_order_items",
              include: [
                {
                  model: InventoryProduct,
                  as: "ERP_inventory_product",
                  attributes: ["id", "name"],
                },
              ],
            },
          ],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (orders.length !== orderIdsIn.length) {
          return {
            status: 400,
            body: { message: "Algunos pedidos no existen o no son de este proveedor" },
          };
        }
        orderById = new Map(orders.map((o) => [Number(o.id), o]));

        const taken = await SupplierPackItem.findAll({
          attributes: ["supplierOrderItemId"],
          transaction: t,
        });
        const takenSet = new Set(taken.map((r) => Number(r.supplierOrderItemId)));

        for (const o of orders) {
          for (const it of o.ERP_supplier_order_items || []) {
            if (!takenSet.has(Number(it.id))) items.push(it);
          }
        }
        itemIds = items.map((it) => Number(it.id));
        // Continúa abajo con kind === "order_group" (puede no haber líneas libres)
      } else {
        if (itemIds.length < 1) {
          return {
            status: 400,
            body: { message: "Seleccioná al menos un producto para la paca" },
          };
        }
        const alreadyInPack = await SupplierPackItem.findAll({
          where: { supplierOrderItemId: { [Op.in]: itemIds } },
          transaction: t,
        });
        if (alreadyInPack.length > 0) {
          return {
            status: 400,
            body: {
              message: `Hay ${alreadyInPack.length} línea(s) que ya están en otra paca`,
            },
          };
        }

        items = await SupplierOrderItem.findAll({
          where: { id: { [Op.in]: itemIds } },
          include: [
            {
              model: InventoryProduct,
              as: "ERP_inventory_product",
              attributes: ["id", "name"],
            },
          ],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (items.length !== itemIds.length) {
          return { status: 400, body: { message: "Algunas líneas no existen" } };
        }

        const orderIds = [
          ...new Set(
            items.map((it) => Number(it.orderId)).filter((id) => Number.isFinite(id) && id > 0)
          ),
        ];
        const orders = await SupplierOrder.findAll({
          where: { id: { [Op.in]: orderIds } },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        orderById = new Map(orders.map((o) => [Number(o.id), o]));
        if (orderById.size !== orderIds.length) {
          return { status: 400, body: { message: "Algunos pedidos de las líneas no existen" } };
        }
        for (const it of items) {
          const order = orderById.get(Number(it.orderId));
          if (!order || Number(order.supplierId) !== supplierId) {
            return {
              status: 400,
              body: {
                message: `La línea #${it.id} (pedido #${it.orderId}) no pertenece a este proveedor`,
              },
            };
          }
          if (order.status === "cancelado") {
            return {
              status: 400,
              body: { message: `El pedido #${order.id} está cancelado` },
            };
          }
        }
      }

      // --- Monto del grupo/paca ---
      let packAmount = round2(req.body?.packAmount);
      if (kind === "order_group") {
        // Evitar que un pedido esté en dos grupos de pago activos a la vez
        const openGroups = await SupplierPack.findAll({
          where: {
            supplierId,
            kind: "order_group",
            status: { [Op.ne]: "cancelled" },
          },
          attributes: ["id", "memberOrderIds"],
          transaction: t,
        });
        for (const g of openGroups) {
          const existingIds = memberOrderIdsOfPack(g);
          const overlap = orderIdsIn.find((oid) => existingIds.includes(oid));
          if (overlap) {
            return {
              status: 400,
              body: { message: `El pedido #${overlap} ya pertenece al grupo #${g.id}` },
            };
          }
        }

        const paidByOrder = new Map();
        const orderIdList = [...orderById.keys()];
        if (orderIdList.length > 0) {
          const pays = await SupplierOrderPayment.findAll({
            where: {
              supplierOrderId: { [Op.in]: orderIdList },
              status: "completed",
            },
            attributes: ["supplierOrderId", "amount"],
            transaction: t,
          });
          for (const p of pays) {
            const oid = Number(p.supplierOrderId);
            paidByOrder.set(oid, round2((paidByOrder.get(oid) || 0) + toNum(p.amount)));
          }
        }

        let sumTotal = 0;
        let sumRemaining = 0;
        const remainingByOrder = new Map();
        for (const [oid, order] of orderById.entries()) {
          const allLines = order.ERP_supplier_order_items || [];
          const total = orderTotal(allLines);
          let paid = toNum(paidByOrder.get(oid) || 0);
          if (order.paidAt && paid <= 0 && total > 0) paid = total;
          const rem = order.paidAt && paid >= total - 0.009
            ? 0
            : round2(Math.max(0, total - paid));
          remainingByOrder.set(oid, rem);
          if (rem > 0.009) {
            sumTotal = round2(sumTotal + total);
            sumRemaining = round2(sumRemaining + rem);
          }
        }

        if (!(sumRemaining > 0.009)) {
          return {
            status: 400,
            body: { message: "Los pedidos seleccionados no tienen saldo pendiente" },
          };
        }

        const memberOrderIds = [...orderById.keys()].filter(
          (oid) => toNum(remainingByOrder.get(oid)) > 0.009
        );
        if (memberOrderIds.length < 1) {
          return {
            status: 400,
            body: { message: "No hay saldo repartible en los pedidos elegidos" },
          };
        }

        // packAmount guarda el total real bruto de los pedidos del grupo (no el saldo neto),
        // para que al recalcular (total - sumaDeAbonosValidos) nunca haya doble descuento.
        packAmount = sumTotal;

        const pack = await SupplierPack.create(
          {
            supplierId,
            concept,
            packAmount,
            kind: "order_group",
            memberOrderIds: JSON.stringify(memberOrderIds),
            status: "open",
            createdBy: user.accountId,
          },
          { transaction: t }
        );

        const fin = await persistLiveOrderGroup(pack, t);

        return {
          status: 201,
          body: {
            packId: pack.id,
            kind: "order_group",
            concept: pack.concept,
            packAmount: fin.total,
            paidAmount: fin.paid,
            remainingAmount: fin.remaining,
            itemCount: items.filter((it) => memberOrderIds.includes(Number(it.orderId))).length,
            orderIds: memberOrderIds,
          },
        };
      }

      // --- carton: reprecio ---
      if (!(packAmount > 0)) {
        return { status: 400, body: { message: "El valor de la paca debe ser mayor a 0" } };
      }

      const totalQty = round2(items.reduce((s, it) => s + toNum(it.quantity), 0));
      if (!(totalQty > 0)) {
        return { status: 400, body: { message: "La cantidad total de la paca debe ser > 0" } };
      }

      const unitPrice = round4(packAmount / totalQty);

      const pack = await SupplierPack.create(
        {
          supplierId,
          concept,
          packAmount,
          kind: "carton",
          status: "open",
          createdBy: user.accountId,
        },
        { transaction: t }
      );

      let allocatedSum = 0;
      const allocations = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const qty = toNum(it.quantity);
        const isLast = i === items.length - 1;
        const lineTotal = isLast
          ? round2(packAmount - allocatedSum)
          : round2(qty * unitPrice);
        allocatedSum = round2(allocatedSum + lineTotal);
        const lineUnit = qty > 0 ? round4(lineTotal / qty) : unitPrice;
        allocations.push({ it, qty, lineTotal, lineUnit });
      }

      for (const row of allocations) {
        const tax = toNum(row.it.taxRate);
        const previousUnitPrice = toNum(row.it.unitPrice);
        const netUnit =
          tax > 0 ? round4(row.lineUnit / (1 + tax / 100)) : row.lineUnit;
        await row.it.update({ unitPrice: netUnit }, { transaction: t });
        await SupplierPackItem.create(
          {
            packId: pack.id,
            supplierOrderId: row.it.orderId,
            supplierOrderItemId: row.it.id,
            quantity: row.qty,
            previousUnitPrice,
            allocatedUnitPrice: netUnit,
            allocatedLineTotal: row.lineTotal,
          },
          { transaction: t }
        );
      }

      return {
        status: 201,
        body: {
          packId: pack.id,
          kind: "carton",
          concept: pack.concept,
          packAmount,
          unitPrice,
          totalQty,
          itemCount: items.length,
          orderIds: [...new Set(items.map((it) => it.orderId))],
        },
      };
    });

    if (result.status >= 400) {
      notifyFail("supplier_pack.create_failed", result.body?.message || "Error creando paca", {
        req,
        httpStatus: result.status,
      });
    } else {
      notifyOk(
        "supplier_pack.created",
        result.body?.kind === "order_group"
          ? `Grupo de pago #${result.body?.packId}`
          : `Paca #${result.body?.packId}`,
        { packId: result.body?.packId }
      );
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("createSupplierPack:", error);
    notifyFail("supplier_pack.create_failed", error.message || "Error creando paca", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({ message: error.message || "Error creando paca" });
  }
};

async function paidSumForPack(packId, transaction) {
  const rows = await SupplierOrderPayment.findAll({
    where: { supplierPackId: packId, status: "completed" },
    attributes: ["amount"],
    transaction,
  });
  return round2(rows.reduce((s, r) => s + toNum(r.amount), 0));
}

/**
 * PUT /supplier-payables/packs/:packId
 * body: { concept?, packAmount? }
 * Recalcula precios solo si no hay abonos a la paca.
 */
export const updateSupplierPack = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const packId = Number(req.params.packId);
    if (!Number.isFinite(packId) || packId <= 0) {
      return res.status(400).json({ message: "Paca inválida" });
    }

    const hasConcept = req.body?.concept != null;
    const hasAmount = req.body?.packAmount != null && req.body.packAmount !== "";
    const concept = hasConcept
      ? String(req.body.concept).trim() || "Paca / cartón"
      : null;
    const packAmount = hasAmount ? round2(req.body.packAmount) : null;

    if (!hasConcept && !hasAmount) {
      return res.status(400).json({ message: "Nada para actualizar" });
    }
    if (hasAmount && !(packAmount > 0)) {
      return res.status(400).json({ message: "El valor de la paca debe ser mayor a 0" });
    }

    const result = await sequelize.transaction(async (t) => {
      const pack = await SupplierPack.findByPk(packId, {
        include: [{ model: SupplierPackItem, as: "items" }],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!pack || pack.status === "cancelled") {
        return { status: 404, body: { message: "Paca no encontrada" } };
      }

      const alreadyPaid = await paidSumForPack(packId, t);
      if (hasAmount && alreadyPaid > 0.009) {
        return {
          status: 400,
          body: {
            message:
              "No se puede cambiar el valor: la paca ya tiene abonos. Desglosala o editá solo el nombre.",
          },
        };
      }

      if (hasConcept) pack.concept = concept;

      if (pack.kind === "order_group") {
        if (hasAmount) {
          return {
            status: 400,
            body: {
              message:
                "El total de un grupo de pago se calcula automáticamente desde los productos de sus pedidos. Editá solo el nombre.",
            },
          };
        }
        await pack.save({ transaction: t });
        const fin = await persistLiveOrderGroup(pack, t);
        return {
          status: 200,
          body: {
            packId: pack.id,
            concept: pack.concept,
            packAmount: fin.total,
          },
        };
      }

      if (hasAmount) {
        const packItems = pack.items || [];
        if (packItems.length === 0) {
          return { status: 400, body: { message: "La paca no tiene líneas" } };
        }
        const isOrderGroup = pack.kind === "order_group";
        const itemIds = packItems.map((r) => Number(r.supplierOrderItemId));
        const orderItems = await SupplierOrderItem.findAll({
          where: { id: { [Op.in]: itemIds } },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        const byId = new Map(orderItems.map((it) => [Number(it.id), it]));

        if (isOrderGroup) {
          const weights = packItems.map((r) => toNum(r.allocatedLineTotal));
          const weightSum = round2(weights.reduce((s, v) => s + v, 0));
          let allocatedSum = 0;
          for (let i = 0; i < packItems.length; i++) {
            const row = packItems[i];
            const isLast = i === packItems.length - 1;
            const lineTotal = isLast
              ? round2(packAmount - allocatedSum)
              : weightSum > 0
                ? round2((packAmount * weights[i]) / weightSum)
                : 0;
            allocatedSum = round2(allocatedSum + lineTotal);
            const qty = toNum(row.quantity);
            row.allocatedLineTotal = lineTotal;
            row.allocatedUnitPrice =
              row.previousUnitPrice != null
                ? toNum(row.previousUnitPrice)
                : toNum(row.allocatedUnitPrice);
            if (qty > 0 && row.previousUnitPrice == null) {
              // keep price; only totals matter for pay split
            }
            await row.save({ transaction: t });
          }
        } else {
          const totalQty = round2(
            packItems.reduce((s, r) => s + toNum(r.quantity), 0)
          );
          if (!(totalQty > 0)) {
            return { status: 400, body: { message: "Cantidad total inválida" } };
          }
          const unitPrice = round4(packAmount / totalQty);
          let allocatedSum = 0;

          for (let i = 0; i < packItems.length; i++) {
            const row = packItems[i];
            const oi = byId.get(Number(row.supplierOrderItemId));
            if (!oi) {
              return { status: 400, body: { message: "Falta una línea de la paca" } };
            }
            const qty = toNum(row.quantity);
            const isLast = i === packItems.length - 1;
            const lineTotal = isLast
              ? round2(packAmount - allocatedSum)
              : round2(qty * unitPrice);
            allocatedSum = round2(allocatedSum + lineTotal);
            const lineUnit = qty > 0 ? round4(lineTotal / qty) : unitPrice;
            const tax = toNum(oi.taxRate);
            const netUnit = tax > 0 ? round4(lineUnit / (1 + tax / 100)) : lineUnit;

            await oi.update({ unitPrice: netUnit }, { transaction: t });
            row.allocatedUnitPrice = netUnit;
            row.allocatedLineTotal = lineTotal;
            row.quantity = qty;
            await row.save({ transaction: t });
          }
        }

        pack.packAmount = packAmount;
        if (pack.status === "closed") pack.status = "open";
      }

      await pack.save({ transaction: t });
      return {
        status: 200,
        body: {
          packId: pack.id,
          concept: pack.concept,
          packAmount: toNum(pack.packAmount),
        },
      };
    });

    if (result.status >= 400) {
      notifyFail("supplier_pack.update_failed", result.body?.message || "Error editando paca", {
        req,
        httpStatus: result.status,
        extra: { packId },
      });
    } else {
      notifyOk("supplier_pack.updated", `Paca #${packId} actualizada`, { packId });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("updateSupplierPack:", error);
    notifyFail("supplier_pack.update_failed", error.message || "Error editando paca", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({ message: error.message || "Error editando paca" });
  }
};

/**
 * POST /supplier-payables/packs/:packId/add-orders
 * body: { orderIds: number[] }
 * Suma pedidos con saldo a un grupo de pago (order_group) ya existente.
 * Sube packAmount en el saldo de los pedidos nuevos (respeta abonos previos del grupo).
 */
export const addOrdersToSupplierPack = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const packId = Number(req.params.packId);
    const orderIdsIn = Array.isArray(req.body?.orderIds)
      ? [...new Set(req.body.orderIds.map((id) => Number(id)).filter((id) => id > 0))]
      : [];

    if (!Number.isFinite(packId) || packId <= 0) {
      return res.status(400).json({ message: "Grupo inválido" });
    }
    if (orderIdsIn.length < 1) {
      return res.status(400).json({ message: "Seleccioná al menos un pedido" });
    }

    const result = await sequelize.transaction(async (t) => {
      const pack = await SupplierPack.findByPk(packId, {
        include: [{ model: SupplierPackItem, as: "items" }],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!pack || pack.status === "cancelled") {
        return { status: 404, body: { message: "Grupo no encontrado" } };
      }
      if (pack.kind !== "order_group") {
        return {
          status: 400,
          body: { message: "Solo se pueden agregar pedidos a un grupo de pago (no a una paca)" },
        };
      }

      let memberOrderIds = [];
      try {
        const raw = pack.memberOrderIds;
        if (raw) {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed)) {
            memberOrderIds = parsed.map((x) => Number(x)).filter((id) => id > 0);
          }
        }
      } catch {
        /* ignore */
      }
      if (memberOrderIds.length < 1 && (pack.items || []).length > 0) {
        memberOrderIds = [
          ...new Set(
            (pack.items || [])
              .map((r) => Number(r.supplierOrderId))
              .filter((id) => id > 0)
          ),
        ];
      }

      const alreadyIn = new Set(memberOrderIds);
      const toAdd = orderIdsIn.filter((id) => !alreadyIn.has(id));
      if (toAdd.length < 1) {
        return {
          status: 400,
          body: { message: "Esos pedidos ya están en este grupo" },
        };
      }

      const orders = await SupplierOrder.findAll({
        where: {
          id: { [Op.in]: toAdd },
          supplierId: pack.supplierId,
          status: { [Op.ne]: "cancelado" },
        },
        include: [
          {
            model: SupplierOrderItem,
            as: "ERP_supplier_order_items",
          },
        ],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (orders.length !== toAdd.length) {
        return {
          status: 400,
          body: {
            message:
              "Uno o más pedidos no existen, están cancelados o no son de este proveedor",
          },
        };
      }

      const openGroups = await SupplierPack.findAll({
        where: {
          supplierId: pack.supplierId,
          kind: "order_group",
          status: { [Op.ne]: "cancelled" },
          id: { [Op.ne]: packId },
        },
        attributes: ["id", "memberOrderIds", "status"],
        transaction: t,
      });
      const takenElsewhere = new Map();
      for (const g of openGroups) {
        let ids = [];
        try {
          const raw = g.memberOrderIds;
          const parsed = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : [];
          if (Array.isArray(parsed)) ids = parsed.map((x) => Number(x));
        } catch {
          /* ignore */
        }
        for (const oid of ids) {
          if (toAdd.includes(oid)) takenElsewhere.set(oid, g.id);
        }
      }
      if (takenElsewhere.size > 0) {
        const sample = [...takenElsewhere.entries()][0];
        return {
          status: 400,
          body: {
            message: `El pedido #${sample[0]} ya está en el grupo #${sample[1]}`,
          },
        };
      }

      const paidRows = await SupplierOrderPayment.findAll({
        where: {
          supplierOrderId: { [Op.in]: toAdd },
          status: "completed",
        },
        attributes: ["supplierOrderId", "amount"],
        transaction: t,
      });
      const paidByOrder = new Map();
      for (const p of paidRows) {
        const oid = Number(p.supplierOrderId);
        paidByOrder.set(oid, round2((paidByOrder.get(oid) || 0) + toNum(p.amount)));
      }

      let sumNewRemaining = 0;
      const remainingByOrder = new Map();
      for (const order of orders) {
        const oid = Number(order.id);
        const total = orderTotal(order.ERP_supplier_order_items || []);
        const paid = toNum(paidByOrder.get(oid) || 0);
        const rem = round2(Math.max(0, total - paid));
        if (rem <= 0.009) {
          return {
            status: 400,
            body: { message: `El pedido #${oid} no tiene saldo pendiente` },
          };
        }
        remainingByOrder.set(oid, rem);
        sumNewRemaining = round2(sumNewRemaining + rem);
      }

      const merged = [...new Set([...memberOrderIds, ...toAdd])];
      pack.memberOrderIds = JSON.stringify(merged);
      if (pack.status === "closed") pack.status = "open";
      await pack.save({ transaction: t });

      const fin = await persistLiveOrderGroup(pack, t);

      return {
        status: 200,
        body: {
          packId: pack.id,
          kind: "order_group",
          concept: pack.concept,
          packAmount: fin.total,
          paidAmount: fin.paid,
          remainingAmount: fin.remaining,
          addedOrderIds: toAdd,
          orderIds: merged,
          addedRemaining: sumNewRemaining,
          createdBy: user.accountId,
        },
      };
    });

    if (result.status >= 400) {
      notifyFail(
        "supplier_pack.add_orders_failed",
        result.body?.message || "Error agregando pedidos al grupo",
        { req, httpStatus: result.status, extra: { packId } }
      );
    } else {
      notifyOk(
        "supplier_pack.orders_added",
        `Pedidos agregados al grupo #${packId}`,
        { packId, orderIds: result.body?.addedOrderIds }
      );
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("addOrdersToSupplierPack:", error);
    notifyFail(
      "supplier_pack.add_orders_failed",
      error.message || "Error agregando pedidos al grupo",
      { error, req, httpStatus: 500 }
    );
    return res.status(500).json({
      message: error.message || "Error agregando pedidos al grupo",
    });
  }
};

/**
 * POST /supplier-payables/packs/:packId/dissolve
 * Desglosa la paca: restaura precios anteriores y libera las líneas.
 */
export const dissolveSupplierPack = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const packId = Number(req.params.packId);
    if (!Number.isFinite(packId) || packId <= 0) {
      return res.status(400).json({ message: "Paca inválida" });
    }

    const result = await sequelize.transaction(async (t) => {
      const pack = await SupplierPack.findByPk(packId, {
        include: [{ model: SupplierPackItem, as: "items" }],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!pack || pack.status === "cancelled") {
        return { status: 404, body: { message: "Paca no encontrada" } };
      }

      const alreadyPaid = await paidSumForPack(packId, t);
      if (alreadyPaid > 0.009) {
        return {
          status: 400,
          body: {
            message:
              "No se puede desglosar: la paca ya tiene abonos. Anulá los abonos primero.",
          },
        };
      }

      const packItems = pack.items || [];
      const itemIds = packItems.map((r) => Number(r.supplierOrderItemId));
      const orderItems =
        itemIds.length > 0
          ? await SupplierOrderItem.findAll({
              where: { id: { [Op.in]: itemIds } },
              transaction: t,
              lock: t.LOCK.UPDATE,
            })
          : [];
      const byId = new Map(orderItems.map((it) => [Number(it.id), it]));

      for (const row of packItems) {
        const oi = byId.get(Number(row.supplierOrderItemId));
        if (oi && row.previousUnitPrice != null) {
          await oi.update(
            { unitPrice: toNum(row.previousUnitPrice) },
            { transaction: t }
          );
        }
        await row.destroy({ transaction: t });
      }

      pack.status = "cancelled";
      await pack.save({ transaction: t });

      return {
        status: 200,
        body: {
          packId,
          dissolved: true,
          restoredItems: packItems.length,
        },
      };
    });

    if (result.status >= 400) {
      notifyFail("supplier_pack.dissolve_failed", result.body?.message || "Error desglosando", {
        req,
        httpStatus: result.status,
        extra: { packId },
      });
    } else {
      notifyOk("supplier_pack.dissolved", `Paca #${packId} desglosada`, { packId });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("dissolveSupplierPack:", error);
    notifyFail("supplier_pack.dissolve_failed", error.message || "Error desglosando", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({ message: error.message || "Error desglosando paca" });
  }
};

/**
 * POST /supplier-payables/packs/:packId/pay
 * - carton: desglosa proporcional por líneas de la paca
 * - order_group: abono al grupo en cascada (no reparte a todos los pedidos)
 */
export const paySupplierPack = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    await ensureSupplierPayablesSchema();

    const packId = Number(req.params.packId);
    const amount = round2(req.body?.amount);
    const method = String(req.body?.method || "efectivo").trim() || "efectivo";
    const note = req.body?.note != null ? String(req.body.note).trim() : "";
    const payDate = req.body?.date ? toAppDateTime(req.body.date) : nowApp();

    if (!Number.isFinite(packId) || packId <= 0) {
      return res.status(400).json({ message: "Paca inválida" });
    }
    if (!(amount > 0)) {
      return res.status(400).json({ message: "El monto del abono debe ser mayor a 0" });
    }

    const result = await sequelize.transaction(async (t) => {
      const pack = await SupplierPack.findByPk(packId, {
        include: [{ model: SupplierPackItem, as: "items" }],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!pack || pack.status === "cancelled") {
        return { status: 404, body: { message: "Paca no encontrada" } };
      }

      const packItems = pack.items || [];
      const isOrderGroup = pack.kind === "order_group";

      let memberOrderIds = [];
      try {
        const raw = pack.memberOrderIds;
        if (raw) {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed)) {
            memberOrderIds = parsed.map((x) => Number(x)).filter((id) => id > 0);
          }
        }
      } catch {
        /* ignore */
      }
      if (memberOrderIds.length < 1 && packItems.length > 0) {
        memberOrderIds = [
          ...new Set(packItems.map((r) => Number(r.supplierOrderId)).filter((id) => id > 0)),
        ];
      }

      if (!isOrderGroup && packItems.length === 0) {
        return { status: 400, body: { message: "La paca no tiene líneas" } };
      }
      if (isOrderGroup && memberOrderIds.length < 1) {
        return { status: 400, body: { message: "El grupo no tiene pedidos" } };
      }

      const pendingPeerIds = memberOrderIds.length
        ? (
            await SupplierOrder.findAll({
              where: {
                id: { [Op.in]: memberOrderIds },
                peerAcceptStatus: "pending_accept",
              },
              attributes: ["id"],
              transaction: t,
            })
          ).map((o) => o.id)
        : [];
      if (pendingPeerIds.length) {
        return {
          status: 400,
          body: {
            message:
              "Hay pedidos del sistema enlazado pendientes de aceptación. Aceptalos antes de pagar el grupo/paca.",
          },
        };
      }

      let allocations = [];
      let totalActuallyPaid = 0;

      if (isOrderGroup) {
        // Bloquea pedidos miembros para evitar abonos concurrentes desfasados
        await SupplierOrder.findAll({
          where: { id: { [Op.in]: memberOrderIds } },
          attributes: ["id"],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        const liveFin = await liveOrderGroupFinancials(pack, { transaction: t });
        const packRemaining = liveFin.remaining;
        if (packRemaining <= 0.009) {
          return { status: 400, body: { message: "Este grupo ya está liquidado" } };
        }
        if (amount > packRemaining + 0.009) {
          return {
            status: 400,
            body: {
              message: `El abono ($${amount.toFixed(2)}) supera el saldo del grupo ($${packRemaining.toFixed(2)})`,
            },
          };
        }

        const entries = [];
        for (const [oid, oFin] of liveFin.perOrder.entries()) {
          if (oFin.remaining > 0.009) {
            entries.push({
              orderId: oid,
              remaining: oFin.remaining,
            });
          }
        }
        allocations = allocateAmountWaterfall(amount, entries);
      } else {
        const alreadyPaid = round2(
          toNum(
            await SupplierOrderPayment.sum("amount", {
              where: { supplierPackId: packId, status: "completed" },
              transaction: t,
            })
          )
        );
        const packRemaining = round2(Math.max(0, toNum(pack.packAmount) - alreadyPaid));
        if (packRemaining <= 0.009) {
          return { status: 400, body: { message: "Esta paca ya está liquidada" } };
        }
        if (amount > packRemaining + 0.009) {
          return {
            status: 400,
            body: {
              message: `El abono ($${amount.toFixed(2)}) supera el saldo de la paca ($${packRemaining.toFixed(2)})`,
            },
          };
        }

        const shareByOrder = new Map();
        for (const row of packItems) {
          const oid = Number(row.supplierOrderId);
          const line = toNum(row.allocatedLineTotal);
          shareByOrder.set(oid, round2((shareByOrder.get(oid) || 0) + line));
        }

        const lockedOrders = await SupplierOrder.findAll({
          where: { id: { [Op.in]: [...shareByOrder.keys()] } },
          include: orderIncludes,
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        const paidRows = await SupplierOrderPayment.findAll({
          where: { supplierOrderId: { [Op.in]: [...shareByOrder.keys()] }, status: "completed" },
          attributes: ["supplierOrderId", "amount"],
          transaction: t,
        });
        const paidMap = new Map();
        for (const p of paidRows) {
          const oid = Number(p.supplierOrderId);
          paidMap.set(oid, round2((paidMap.get(oid) || 0) + toNum(p.amount)));
        }

        const entries = [];
        for (const ord of lockedOrders) {
          const oid = Number(ord.id);
          const total = orderTotal(ord.ERP_supplier_order_items || []);
          let paid = toNum(paidMap.get(oid) || 0);
          if (ord.paidAt && paid <= 0 && total > 0) paid = total;
          const rem = round2(Math.max(0, total - paid));
          const share = toNum(shareByOrder.get(oid) || 0);
          if (share > 0 && rem > 0.009) {
            entries.push({ orderId: oid, share, remaining: rem });
          }
        }
        allocations = allocateAmountAcrossOrders(amount, entries);
      }

      totalActuallyPaid = round2(allocations.reduce((s, a) => s + toNum(a.amount), 0));
      if (!(totalActuallyPaid > 0.009)) {
        return { status: 400, body: { message: "No se pudo desglosar el pago del grupo" } };
      }

      const supplier = await Supplier.findByPk(pack.supplierId, { transaction: t });
      const supplierName = supplier?.name || "Proveedor";

      const expense = await Expense.create(
        {
          date: payDate,
          amount: totalActuallyPaid,
          concept: isOrderGroup
            ? `Abono grupo #${pack.id} — ${pack.concept} — ${supplierName}`
            : `Abono paca #${pack.id} — ${pack.concept} — ${supplierName}`,
          category: "Compras",
          referenceType: "supplier_pack_abono",
          referenceId: pack.id,
          counterpartyName: supplierName,
          createdBy: user.accountId,
          status: "paid",
        },
        { transaction: t }
      );

      const paymentIds = [];
      const breakdown = [];

      for (const alloc of allocations) {
        const order = await SupplierOrder.findByPk(alloc.orderId, {
          include: orderIncludes,
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!order) continue;

        const total = orderTotal(order.ERP_supplier_order_items || []);
        let paid = await paidSumForOrder(order.id, t);
        if (order.paidAt && paid <= 0 && total > 0) paid = total;
        const remaining = round2(Math.max(0, total - paid));
        const payAmt = round2(Math.min(alloc.amount, remaining));
        if (!(payAmt > 0.009)) continue;

        const payment = await SupplierOrderPayment.create(
          {
            supplierOrderId: order.id,
            supplierId: pack.supplierId,
            supplierPackId: pack.id,
            date: payDate,
            amount: payAmt,
            method,
            note:
              note ||
              (isOrderGroup
                ? `Abono grupo #${pack.id}`
                : `Abono paca #${pack.id} · desglose pedido #${order.id}`),
            status: "completed",
            expenseId: expense.id,
            createdBy: user.accountId,
          },
          { transaction: t }
        );
        paymentIds.push(payment.id);

        const newPaid = round2(paid + payAmt);
        const newRemaining = await syncOrderPaidFlag(
          order,
          total,
          newPaid,
          method,
          payDate,
          t
        );
        breakdown.push({
          orderId: order.id,
          amount: payAmt,
          paidAmount: newPaid,
          remainingAmount: newRemaining,
        });
      }

      if (isOrderGroup) {
        const finAfter = await persistLiveOrderGroup(pack, t);
        return {
          status: 200,
          body: {
            packId: pack.id,
            amount: totalActuallyPaid,
            paidAmount: finAfter.paid,
            remainingAmount: finAfter.remaining,
            fullyPaid: finAfter.remaining <= 0.009,
            paymentIds,
            breakdown,
          },
        };
      }

      const newPackPaid = round2(
        toNum(
          await SupplierOrderPayment.sum("amount", {
            where: { supplierPackId: packId, status: "completed" },
            transaction: t,
          })
        )
      );
      const newPackRemaining = round2(Math.max(0, toNum(pack.packAmount) - newPackPaid));
      if (newPackRemaining <= 0.009 && pack.status !== "closed") {
        pack.status = "closed";
        await pack.save({ transaction: t });
      }

      return {
        status: 200,
        body: {
          packId: pack.id,
          amount: totalActuallyPaid,
          paidAmount: newPackPaid,
          remainingAmount: newPackRemaining,
          fullyPaid: newPackRemaining <= 0.009,
          paymentIds,
          breakdown,
        },
      };
    });

    if (result.status >= 400) {
      notifyFail("supplier_pack.paid_failed", result.body?.message || "Error abonando paca", {
        req,
        httpStatus: result.status,
        extra: { packId },
      });
    } else {
      notifyOk("supplier_pack.paid", `Abono paca #${packId}`, {
        packId,
        amount: result.body?.amount,
      });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("paySupplierPack:", error);
    notifyFail("supplier_pack.paid_failed", "Error abonando paca", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({ message: "Error abonando paca" });
  }
};
