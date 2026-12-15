/**
 * Finanzas de grupos de pago a proveedor (order_group).
 * Total y saldo se calculan SIEMPRE en vivo: suma de líneas actuales − abonos válidos.
 * Un abono (con o sin supplierPackId) se cuenta una sola vez.
 */
import { Op } from "sequelize";
import {
  SupplierOrder,
  SupplierOrderItem,
} from "../models/Orders.js";
import { InventoryProduct } from "../models/Inventory.js";
import { SupplierPack, SupplierPackItem, SupplierOrderPayment } from "../models/Finance.js";
import { nowApp } from "./appDateTime.js";

const toNum = (v, d = 0) => {
  const n = Number(v ?? d);
  return Number.isFinite(n) ? n : d;
};

export const round2 = (n) => Math.round((toNum(n) + Number.EPSILON) * 100) / 100;

export function orderLineTotal(it) {
  const gross = toNum(it.quantity) * toNum(it.unitPrice);
  const disc = Math.max(0, toNum(it.discount));
  const line = Math.max(0, gross - disc);
  return round2(line * (1 + toNum(it.taxRate) / 100));
}

export function orderItemsTotal(items = []) {
  let sub = 0;
  let iva = 0;
  for (const it of items) {
    const gross = toNum(it.quantity) * toNum(it.unitPrice);
    const disc = Math.max(0, toNum(it.discount));
    const line = Math.max(0, gross - disc);
    sub += line;
    iva += line * (toNum(it.taxRate) / 100);
  }
  return round2(round2(sub) + round2(iva));
}

export function parseMemberOrderIds(raw) {
  try {
    const parsed = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : [];
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map((x) => Number(x)).filter((id) => id > 0))];
  } catch {
    return [];
  }
}

export function memberOrderIdsOfPack(pack) {
  const fromJson = parseMemberOrderIds(pack?.memberOrderIds);
  if (fromJson.length) return fromJson;
  const fromItems = (pack?.items || [])
    .map((r) => Number(r.supplierOrderId))
    .filter((id) => id > 0);
  return [...new Set(fromItems)];
}

/** Suma de abonos completed por pedido (cada fila de pago una sola vez). */
export async function paidByOrderIds(orderIds, transaction) {
  const map = new Map();
  const ids = [...new Set((orderIds || []).map(Number).filter((id) => id > 0))];
  if (!ids.length) return map;
  const pays = await SupplierOrderPayment.findAll({
    where: { supplierOrderId: { [Op.in]: ids }, status: "completed" },
    attributes: ["supplierOrderId", "amount"],
    transaction,
  });
  for (const p of pays) {
    const oid = Number(p.supplierOrderId);
    map.set(oid, round2((map.get(oid) || 0) + toNum(p.amount)));
  }
  return map;
}

export function orderFinancials(order, paidRaw) {
  const items = order?.ERP_supplier_order_items || [];
  const total = orderItemsTotal(items);
  let paid = toNum(paidRaw);
  // Pedido marcado pagado a la antigua, sin filas de abono
  if (order?.paidAt && paid <= 0 && total > 0) paid = total;
  const remaining =
    order?.paidAt && paid >= total - 0.009
      ? 0
      : round2(Math.max(0, total - paid));
  return { total, paid: round2(paid), remaining };
}

/** Sincroniza paidAt de un pedido a proveedor según total real vs abonos válidos. */
export async function syncOrderPaidFlag(order, total, paidSum, paymentMethod, payDate, transaction) {
  const remaining = round2(Math.max(0, total - paidSum));
  if (remaining <= 0.009 && total > 0.009) {
    order.paidAt = payDate || order.paidAt || nowApp();
    if (paymentMethod) order.paymentMethod = paymentMethod;
  } else {
    order.paidAt = null;
  }
  await order.save({ transaction });
  return remaining;
}

/**
 * Total / abonado / saldo de un grupo de pago, con los pedidos e ítems actuales.
 */
export async function liveOrderGroupFinancials(pack, { transaction } = {}) {
  const memberIds = memberOrderIdsOfPack(pack);
  if (!memberIds.length) {
    return { memberIds, total: 0, paid: 0, remaining: 0, perOrder: new Map() };
  }
  const orders = await SupplierOrder.findAll({
    where: { id: { [Op.in]: memberIds }, status: { [Op.ne]: "cancelado" } },
    include: [{ model: SupplierOrderItem, as: "ERP_supplier_order_items" }],
    transaction,
  });
  const paidMap = await paidByOrderIds(memberIds, transaction);
  const perOrder = new Map();
  let total = 0;
  let paid = 0;
  let remaining = 0;
  for (const o of orders) {
    const fin = orderFinancials(o, paidMap.get(Number(o.id)) || 0);
    perOrder.set(Number(o.id), { order: o, ...fin });
    total = round2(total + fin.total);
    paid = round2(paid + fin.paid);
    remaining = round2(remaining + fin.remaining);
  }
  return {
    memberIds,
    total,
    paid,
    remaining,
    perOrder,
  };
}

/**
 * Cálculo en lote (sin N+1) de grupos order_group para el workbench de cobranzas.
 */
export async function computeOrderGroupsFinancialsMap(packs = [], { transaction } = {}) {
  const groupPacks = (packs || []).filter((p) => p.kind === "order_group");
  const result = new Map();
  if (!groupPacks.length) return result;

  const allMemberIds = new Set();
  const membersByPackId = new Map();
  for (const pack of groupPacks) {
    const mIds = memberOrderIdsOfPack(pack);
    membersByPackId.set(Number(pack.id), mIds);
    for (const id of mIds) allMemberIds.add(id);
  }

  const orderIdList = [...allMemberIds];
  const [orders, paidMap] = orderIdList.length
    ? await Promise.all([
        SupplierOrder.findAll({
          where: { id: { [Op.in]: orderIdList }, status: { [Op.ne]: "cancelado" } },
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
          transaction,
        }),
        paidByOrderIds(orderIdList, transaction),
      ])
    : [[], new Map()];

  const orderById = new Map(orders.map((o) => [Number(o.id), o]));

  for (const pack of groupPacks) {
    const pid = Number(pack.id);
    const mIds = membersByPackId.get(pid) || [];
    let total = 0;
    let paid = 0;
    let remaining = 0;
    const liveItems = [];

    for (const oid of mIds) {
      const o = orderById.get(oid);
      if (!o) continue;
      const fin = orderFinancials(o, paidMap.get(oid) || 0);
      total = round2(total + fin.total);
      paid = round2(paid + fin.paid);
      remaining = round2(remaining + fin.remaining);
      for (const it of o.ERP_supplier_order_items || []) {
        liveItems.push({
          id: it.id,
          supplierOrderItemId: it.id,
          supplierOrderId: oid,
          quantity: toNum(it.quantity),
          allocatedUnitPrice: toNum(it.unitPrice),
          allocatedLineTotal: orderLineTotal(it),
          previousUnitPrice: toNum(it.unitPrice),
          product: it.ERP_inventory_product?.name || "(sin nombre)",
          productId: it.productId ?? null,
        });
      }
    }

    result.set(pid, {
      memberIds: mIds,
      total,
      paid,
      remaining,
      liveItems,
    });
  }

  return result;
}

/**
 * Reconstruye las líneas visibles del grupo con los ítems actuales
 * (si se destruyeron/recrearon al editar el pedido).
 * No pisa líneas que ya están en otra paca (carton).
 */
export async function rebuildOrderGroupLines(pack, transaction) {
  const memberIds = memberOrderIdsOfPack(pack);
  if (!memberIds.length) return;

  const orders = await SupplierOrder.findAll({
    where: { id: { [Op.in]: memberIds }, status: { [Op.ne]: "cancelado" } },
    include: [{ model: SupplierOrderItem, as: "ERP_supplier_order_items" }],
    transaction,
  });

  const others = await SupplierPackItem.findAll({
    where: { packId: { [Op.ne]: pack.id } },
    attributes: ["supplierOrderItemId"],
    transaction,
  });
  const takenElsewhere = new Set(others.map((r) => Number(r.supplierOrderItemId)));

  await SupplierPackItem.destroy({ where: { packId: pack.id }, transaction });

  for (const order of orders) {
    for (const it of order.ERP_supplier_order_items || []) {
      if (takenElsewhere.has(Number(it.id))) continue;
      const qty = toNum(it.quantity);
      await SupplierPackItem.create(
        {
          packId: pack.id,
          supplierOrderId: order.id,
          supplierOrderItemId: it.id,
          quantity: qty,
          previousUnitPrice: toNum(it.unitPrice),
          allocatedUnitPrice: toNum(it.unitPrice),
          allocatedLineTotal: orderLineTotal(it),
        },
        { transaction }
      );
    }
  }
}

/**
 * Recalcula y persiste packAmount = total real; cierra si saldo ≈ 0.
 */
export async function persistLiveOrderGroup(pack, transaction) {
  if (pack.kind === "order_group") {
    await rebuildOrderGroupLines(pack, transaction);
  }
  const fresh = await SupplierPack.findByPk(pack.id, {
    include: [{ model: SupplierPackItem, as: "items" }],
    transaction,
  });
  const fin = await liveOrderGroupFinancials(fresh || pack, { transaction });
  const target = fresh || pack;
  target.packAmount = fin.total;
  if (fin.remaining <= 0.009 && fin.total > 0.009) {
    target.status = "closed";
  } else if (target.status === "closed" && fin.remaining > 0.009) {
    target.status = "open";
  }
  await target.save({ transaction });
  return fin;
}

/**
 * Tras editar/abonar un pedido: actualiza todos los grupos de pago que lo contienen.
 */
export async function syncSupplierOrderGroupsForOrderIds(orderIds, transaction) {
  const ids = [...new Set((orderIds || []).map(Number).filter((id) => id > 0))];
  if (!ids.length) return [];

  const groups = await SupplierPack.findAll({
    where: { kind: "order_group", status: { [Op.ne]: "cancelled" } },
    include: [{ model: SupplierPackItem, as: "items" }],
    transaction,
  });

  const touched = [];
  for (const pack of groups) {
    const members = memberOrderIdsOfPack(pack);
    if (!ids.some((id) => members.includes(id))) continue;
    const fin = await persistLiveOrderGroup(pack, transaction);
    touched.push({ packId: pack.id, ...fin });
  }
  return touched;
}
