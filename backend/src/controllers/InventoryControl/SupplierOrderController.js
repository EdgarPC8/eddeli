import { Op } from "sequelize";
import { format } from "date-fns";
import { toAppDateTime, nowApp } from "../../utils/appDateTime.js";
import { es } from "date-fns/locale";
import { sequelize } from "../../database/connection.js";
import {
  Supplier,
  SupplierOrder,
  SupplierOrderItem,
} from "../../models/Orders.js";
import { InventoryProduct, InventoryMovement, InventoryBatch, Store } from "../../models/Inventory.js";
import { Expense, SupplierOrderPayment, SupplierPack, SupplierPackItem } from "../../models/Finance.js";
import { getHeaderToken, verifyJWT } from "../../libs/jwt.js";
import { notifyOk, notifyFail } from "../../services/notifyRaptorSolutions.js";
import { ensureInventoryBatchesSchema } from "./BatchController.js";
import {
  paidByOrderIds,
  syncOrderPaidFlag,
  syncSupplierOrderGroupsForOrderIds,
  memberOrderIdsOfPack,
  persistLiveOrderGroup,
} from "../../utils/supplierOrderGroupFinance.js";

/** Normaliza Nº factura para comparar duplicados. */
function normalizeInvoiceNumber(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, "")
    .toUpperCase()
    .slice(0, 80);
}

/**
 * Busca otra compra del mismo proveedor con el mismo Nº de factura.
 * @returns {Promise<null|{id:number,date:*,invoiceNumber:string}>}
 */
async function findDuplicateSupplierInvoice({
  supplierId,
  invoiceNumber,
  excludeOrderId = null,
}) {
  const inv = normalizeInvoiceNumber(invoiceNumber);
  if (!inv || !supplierId) return null;
  const where = {
    supplierId: Number(supplierId),
    invoiceNumber: { [Op.ne]: null },
  };
  if (excludeOrderId) where.id = { [Op.ne]: Number(excludeOrderId) };
  const rows = await SupplierOrder.findAll({
    where,
    attributes: ["id", "date", "invoiceNumber", "status", "receivedAt"],
    order: [["id", "DESC"]],
    limit: 40,
  });
  const hit = rows.find(
    (r) => normalizeInvoiceNumber(r.invoiceNumber) === inv,
  );
  if (!hit) return null;
  return {
    id: hit.id,
    date: hit.date,
    invoiceNumber: hit.invoiceNumber,
    status: hit.status,
    receivedAt: hit.receivedAt,
  };
}

function parseCalendarDate(value) {
  const s = String(value || "").trim();
  if (!s) {
    const err = new Error("La fecha de la compra no es válida");
    err.statusCode = 400;
    throw err;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    const dt = new Date(y, m - 1, d, 12, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
      const err = new Error("La fecha de la compra no es válida");
      err.statusCode = 400;
      throw err;
    }
    return dt;
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    const err = new Error("La fecha de la compra no es válida");
    err.statusCode = 400;
    throw err;
  }
  return d;
}
import { isMultiStockEnabled } from "../../services/appSettingsService.js";
import {
  adjustStoreStock,
  ensureBodegaStore,
  ensureStoreLocationKindEnum,
  getDefaultStockStoreId,
  storeHoldsInventory,
} from "../../services/storeStockService.js";
import {
  ensurePaymentScheduleSchema,
  replaceSupplierInstallments,
  syncSupplierInstallmentsPreservingPaid,
  loadSupplierInstallmentsMap,
  attachInstallmentsToRows,
} from "../../services/orderPaymentScheduleService.js";
import {
  resolveSupplierOrderPayDate,
  resolveSupplierOrderReceiveDate,
  syncSupplierOrderFinanceDates,
} from "../../utils/supplierOrderFinanceUtils.js";
import {
  canFinanceCascadeCorrection,
  cleanupSupplierOrderFinance,
} from "../../utils/financeCascadeUtils.js";

const toNum = (v, d = 0) => {
  const n = Number(v ?? d);
  return Number.isFinite(n) ? n : d;
};

let supplierItemLotSchemaReady = false;

async function ensureSupplierOrderItemLotSchema() {
  if (supplierItemLotSchemaReady) return;
  const cols = [
    ["packKey", "VARCHAR(64) NULL"],
    ["packName", "VARCHAR(120) NULL"],
    ["lotCode", "VARCHAR(80) NULL"],
    ["expiresAt", "DATE NULL"],
    ["manufacturedAt", "DATE NULL"],
    ["inventoryBatchId", "INT NULL"],
  ];
  for (const [name, ddl] of cols) {
    try {
      const [found] = await sequelize.query(
        `SHOW COLUMNS FROM \`ERP_supplier_order_items\` LIKE '${name}'`,
      );
      if (!Array.isArray(found) || found.length === 0) {
        await sequelize.query(
          `ALTER TABLE \`ERP_supplier_order_items\` ADD COLUMN \`${name}\` ${ddl}`,
        );
      }
    } catch (e) {
      console.warn(`ensureSupplierOrderItemLotSchema ${name}:`, e?.message || e);
    }
  }
  try {
    const [found] = await sequelize.query(
      "SHOW COLUMNS FROM `ERP_supplier_orders` LIKE 'receivedStoreId'",
    );
    if (!Array.isArray(found) || found.length === 0) {
      await sequelize.query(
        "ALTER TABLE `ERP_supplier_orders` ADD COLUMN `receivedStoreId` INT NULL",
      );
    }
  } catch (e) {
    console.warn("ensureSupplierOrder receivedStoreId:", e?.message || e);
  }
  try {
    const [found] = await sequelize.query(
      "SHOW COLUMNS FROM `ERP_supplier_orders` LIKE 'invoiceNumber'",
    );
    if (!Array.isArray(found) || found.length === 0) {
      await sequelize.query(
        "ALTER TABLE `ERP_supplier_orders` ADD COLUMN `invoiceNumber` VARCHAR(80) NULL",
      );
    }
  } catch (e) {
    console.warn("ensureSupplierOrder invoiceNumber:", e?.message || e);
  }
  try {
    await sequelize.query(
      "ALTER TABLE `ERP_supplier_order_items` MODIFY COLUMN `unitPrice` DECIMAL(14,6) NOT NULL DEFAULT 0",
    );
  } catch (e) {
    console.warn("ensureSupplierOrder unitPrice precision:", e?.message || e);
  }
  try {
    const [found] = await sequelize.query(
      "SHOW COLUMNS FROM `ERP_supplier_order_items` LIKE 'discount'",
    );
    if (!Array.isArray(found) || found.length === 0) {
      await sequelize.query(
        "ALTER TABLE `ERP_supplier_order_items` ADD COLUMN `discount` DECIMAL(14,6) NOT NULL DEFAULT 0",
      );
    }
  } catch (e) {
    console.warn("ensureSupplierOrder discount:", e?.message || e);
  }
  supplierItemLotSchemaReady = true;
}

/**
 * Local donde entra el stock al recibir.
 * - Sin multistock: siempre el local de operación (Caja lee ERP_store_stocks, no solo product.stock).
 * - Con multistock: Bodega/sucursal indicada (o default si no es requireExplicit).
 */
async function resolveReceiveStoreId(body, { transaction, requireExplicit = false } = {}) {
  const multi = isMultiStockEnabled();
  if (!multi) {
    return await getDefaultStockStoreId({ transaction });
  }

  let sid =
    body?.storeId != null && body.storeId !== ""
      ? Number(body.storeId)
      : null;
  if (!Number.isFinite(sid) || sid <= 0) {
    if (requireExplicit) {
      throw new Error("Con multistock debes indicar Bodega o una sucursal para recibir.");
    }
    sid = await getDefaultStockStoreId({ transaction });
  }
  const store = await Store.findByPk(sid, { transaction });
  if (!store || !storeHoldsInventory(store.locationKind)) {
    throw new Error("El local de recepción debe ser Bodega o sucursal propia.");
  }
  return Number(store.id);
}

/** Siempre escribe en ERP_store_stocks (+ sincroniza product.stock). */
async function applyReceiveQty({ product, qty, storeId, transaction }) {
  const sid =
    storeId != null && Number(storeId) > 0
      ? Number(storeId)
      : await getDefaultStockStoreId({ transaction });
  await adjustStoreStock(sid, product.id, qty, {
    transaction,
    allowNegative: qty < 0,
  });
  await product.reload({ transaction });
}

function parseDayOnly(raw) {
  if (raw == null || raw === "") return null;
  const s = String(raw).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/** Campos de paca/lote por línea (pedido proveedor). */
function itemPackLotFields(row = {}) {
  const packKey = row.packKey != null && String(row.packKey).trim()
    ? String(row.packKey).trim().slice(0, 64)
    : null;
  const packName = row.packName != null && String(row.packName).trim()
    ? String(row.packName).trim().slice(0, 120)
    : null;
  const lotCode = row.lotCode != null && String(row.lotCode).trim()
    ? String(row.lotCode).trim().slice(0, 80)
    : null;
  const expiresAt = parseDayOnly(row.expiresAt);
  const manufacturedAt = parseDayOnly(row.manufacturedAt);
  if (manufacturedAt && expiresAt && manufacturedAt > expiresAt) {
    throw new Error("La fecha de elaboración no puede ser posterior al vencimiento");
  }
  return { packKey, packName, lotCode, expiresAt, manufacturedAt };
}

/**
 * Arma el payload de una línea. Si el descuento supera el subtotal solo por
 * redondeo de centavos (típico en XML SRI), lo ajusta y devuelve `roundingNote`.
 * @returns {{ payload: object, roundingNote: string|null }}
 */
function buildItemCreatePayload(orderId, row) {
  const productId = Number(row.productId);
  const quantity = toNum(row.quantity);
  if (!productId || quantity <= 0) throw new Error("Ítem inválido en el pedido");
  const unitRaw = row.unitPrice ?? row.price ?? 0;
  if (!Number.isFinite(Number(unitRaw))) throw new Error("Precio unitario inválido");
  const unitPrice = Number(unitRaw);
  if (unitPrice < 0) throw new Error("El precio unitario no puede ser negativo");
  const discountRaw = row.discount ?? 0;
  if (!Number.isFinite(Number(discountRaw))) throw new Error("Descuento inválido");
  const lineGross = quantity * unitPrice;
  let discount = Math.max(0, Number(discountRaw));
  let roundingNote = null;
  const lineCents = Math.round(lineGross * 100);
  const discCents = Math.round(discount * 100);
  if (discCents > lineCents) {
    // Hasta 1¢ de holgura por redondeo de factura (P.U. con muchos decimales vs desc. en centavos).
    if (discCents <= lineCents + 1) {
      const before = discount;
      discount = Math.max(0, Number(lineGross.toFixed(6)));
      roundingNote =
        `Producto #${productId}: el descuento ($${before.toFixed(2)}) superaba por ~1¢ el subtotal ` +
        `cantidad×P.U. ($${lineGross.toFixed(4)} → $${(lineCents / 100).toFixed(2)} redondeado). ` +
        `Es normal en facturas SRI: el descuento viene en centavos y el precio unitario sin IVA tiene más decimales. ` +
        `Se ajustó el descuento al subtotal de la línea para poder guardar.`;
    } else {
      throw new Error(
        `El descuento ($${discount.toFixed(2)}) no puede superar el subtotal de la línea ` +
          `(cantidad × P.U. = $${lineGross.toFixed(2)}). ` +
          `Si viene de una factura, revisá el descuento o el precio unitario: a veces el descuento ` +
          `está redondeado a centavos y el P.U. trae más decimales (diferencia de 1¢).`,
      );
    }
  }
  const lot = itemPackLotFields(row);
  return {
    payload: {
      orderId,
      productId,
      quantity,
      unitPrice,
      discount,
      taxRate: Math.max(0, toNum(row.taxRate, 0)),
      ...lot,
    },
    roundingNote,
  };
}

function parseRangeDate(value, endOfDay = false) {
  if (!value || typeof value !== "string") return null;
  const d = new Date(`${value.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  if (endOfDay) d.setHours(23, 59, 59, 999);
  return d;
}

function formatSupplierOrderBase(order) {
  return {
    ...order.toJSON(),
    orderKind: "supplier",
    date: format(new Date(order.date), "dd/MM/yyyy HH:mm:ss", { locale: es }),
    receivedAt: order.receivedAt
      ? format(new Date(order.receivedAt), "dd/MM/yyyy HH:mm:ss", { locale: es })
      : null,
    paidAt: order.paidAt
      ? format(new Date(order.paidAt), "dd/MM/yyyy HH:mm:ss", { locale: es })
      : null,
    createdAt: format(new Date(order.createdAt), "dd/MM/yyyy HH:mm:ss", { locale: es }),
    updatedAt: format(new Date(order.updatedAt), "dd/MM/yyyy HH:mm:ss", { locale: es }),
  };
}

const orderIncludes = [
  { model: Supplier, as: "ERP_supplier" },
  {
    model: SupplierOrderItem,
    as: "ERP_supplier_order_items",
    include: [
      {
        model: InventoryProduct,
        as: "ERP_inventory_product",
        required: false,
      },
    ],
  },
];

function lineNet(it) {
  const gross = toNum(it.quantity) * toNum(it.unitPrice);
  const disc = Math.max(0, toNum(it.discount, 0));
  return Math.max(0, gross - disc);
}

function orderTotal(items = []) {
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  let sub = 0;
  let iva = 0;
  for (const it of items) {
    const line = lineNet(it);
    sub += line;
    iva += line * (toNum(it.taxRate) / 100);
  }
  return round2(round2(sub) + round2(iva));
}

/**
 * Actualiza ítems de un pedido en sitio (preserva IDs existentes por id o productId)
 * para no romper referencias de pacas/cartones ni dejar huérfanos.
 */
async function replaceOrderItemsPreservingLinks(orderId, normalizedPayloads, transaction) {
  const existing = await SupplierOrderItem.findAll({
    where: { orderId },
    order: [["id", "ASC"]],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });

  const existingIds = existing.map((it) => Number(it.id));
  const packLinks = existingIds.length
    ? await SupplierPackItem.findAll({
        where: { supplierOrderItemId: { [Op.in]: existingIds } },
        include: [{ model: SupplierPack, as: "pack", attributes: ["id", "kind", "status"] }],
        transaction,
      })
    : [];
  const cartonItemIds = new Set(
    packLinks
      .filter((l) => l.pack && l.pack.status !== "cancelled" && l.pack.kind !== "order_group")
      .map((l) => Number(l.supplierOrderItemId))
  );

  const byId = new Map(existing.map((it) => [Number(it.id), it]));
  const usedIds = new Set();

  for (const row of normalizedPayloads) {
    const reqId = row.id != null ? Number(row.id) : null;
    let target = Number.isFinite(reqId) && !usedIds.has(reqId) ? byId.get(reqId) : null;
    if (!target) {
      target = existing.find(
        (it) => !usedIds.has(Number(it.id)) && Number(it.productId) === Number(row.productId)
      );
    }
    if (target) {
      usedIds.add(Number(target.id));
      const { id: _ignoreId, ...fields } = row;
      await target.update(fields, { transaction });
    } else {
      const { id: _ignoreId, ...fields } = row;
      const created = await SupplierOrderItem.create(fields, { transaction });
      usedIds.add(Number(created.id));
    }
  }

  const toDeleteIds = existing
    .filter((it) => !usedIds.has(Number(it.id)))
    .map((it) => Number(it.id));

  if (toDeleteIds.length) {
    const blocked = toDeleteIds.find((id) => cartonItemIds.has(id));
    if (blocked) {
      throw new Error(
        `El ítem #${blocked} pertenece a una paca/cartón activa. Desglosala antes de eliminarlo.`
      );
    }
    await SupplierPackItem.destroy({
      where: { supplierOrderItemId: { [Op.in]: toDeleteIds } },
      transaction,
    });
    await SupplierOrderItem.destroy({
      where: { id: { [Op.in]: toDeleteIds } },
      transaction,
    });
  }
}

/**
 * Recalcula de forma atómica el estado pagado del pedido (saldo = totalReal - abonosVálidos)
 * y actualiza cualquier Grupo de Pago (order_group) al que pertenezca.
 */
async function recalcOrderAndGroupsAfterItemsChange(order, transaction) {
  const currentItems = await SupplierOrderItem.findAll({
    where: { orderId: order.id },
    transaction,
  });
  const newTotal = orderTotal(currentItems);
  const paidMap = await paidByOrderIds([order.id], transaction);
  const paidSum = paidMap.get(Number(order.id)) || 0;
  await syncOrderPaidFlag(order, newTotal, paidSum, order.paymentMethod, order.paidAt, transaction);
  await syncSupplierOrderGroupsForOrderIds([order.id], transaction);
}

/** Incluye total / abonado / saldo para abonos parciales desde el calendario. */
async function formatSupplierOrdersList(orders) {
  const list = Array.isArray(orders) ? orders : [];
  try {
    await SupplierOrderPayment.sync();
  } catch {
    /* ignore */
  }

  const ids = list.map((o) => o.id).filter(Boolean);
  const paidByOrderId = new Map();
  const paymentsByOrderId = new Map();

  if (ids.length > 0) {
    const payments = await SupplierOrderPayment.findAll({
      where: { supplierOrderId: { [Op.in]: ids }, status: "completed" },
      attributes: ["id", "supplierOrderId", "date", "amount", "method", "note", "status"],
      order: [["date", "DESC"]],
    });
    for (const p of payments) {
      const oid = Number(p.supplierOrderId);
      paidByOrderId.set(oid, Number(((paidByOrderId.get(oid) || 0) + toNum(p.amount)).toFixed(2)));
      if (!paymentsByOrderId.has(oid)) paymentsByOrderId.set(oid, []);
      paymentsByOrderId.get(oid).push({
        id: p.id,
        date: p.date ? format(new Date(p.date), "dd/MM/yyyy HH:mm:ss", { locale: es }) : null,
        amount: Number(toNum(p.amount).toFixed(2)),
        method: p.method || "efectivo",
        note: p.note || "",
        status: p.status,
      });
    }
  }

  const rowsWithPaid = list.map((order) => {
    const base = formatSupplierOrderBase(order);
    const total = orderTotal(order.ERP_supplier_order_items || []);
    let paid = toNum(paidByOrderId.get(Number(order.id)) || 0);
    if (order.paidAt && paid <= 0 && total > 0) paid = total;
    const remaining =
      order.paidAt && paid >= total - 0.009
        ? 0
        : Number(Math.max(0, total - paid).toFixed(2));

    return {
      ...base,
      totalAmount: total,
      paidAmount: paid,
      remainingAmount: remaining,
      payments: paymentsByOrderId.get(Number(order.id)) || [],
    };
  });

  await ensurePaymentScheduleSchema();
  const instMap = await loadSupplierInstallmentsMap(list.map((o) => o.id));
  return attachInstallmentsToRows(rowsWithPaid, instMap);
}

/** GET /orders/supplier-orders/check-invoice?supplierId=&invoiceNumber=&excludeId= */
export const checkSupplierInvoiceDuplicate = async (req, res) => {
  try {
    const dup = await findDuplicateSupplierInvoice({
      supplierId: req.query.supplierId,
      invoiceNumber: req.query.invoiceNumber,
      excludeOrderId: req.query.excludeId || null,
    });
    return res.json({ duplicate: Boolean(dup), existing: dup });
  } catch (error) {
    return res.status(500).json({ message: error.message || "Error al verificar factura" });
  }
};

export const getSupplierOrders = async (req, res) => {
  try {
    await ensureSupplierOrderItemLotSchema();
    await ensurePaymentScheduleSchema();
    const fromDate = parseRangeDate(req.query.from, false);
    const toDate = parseRangeDate(req.query.to, true);
    const where = {};
    if (fromDate || toDate) {
      where.date = {};
      if (fromDate) where.date[Op.gte] = fromDate;
      if (toDate) where.date[Op.lte] = toDate;
    }

    const token = getHeaderToken(req);
    const user = token ? await verifyJWT(token).catch(() => null) : null;
    const rol = String(user?.loginRol || "");
    if (rol === "Proveedor" || rol === "Proovedor") {
      const { getLinkedSupplierIdsForAccount } = await import(
        "../../services/supplierAccountService.js"
      );
      const ids = await getLinkedSupplierIdsForAccount(user.accountId);
      if (!ids.length) return res.json([]);
      where.supplierId = { [Op.in]: ids };
    }

    const rows = await SupplierOrder.findAll({
      where,
      include: orderIncludes,
      order: [["date", "DESC"]],
    });
    res.json(await formatSupplierOrdersList(rows));
  } catch (error) {
    console.error("getSupplierOrders:", error);
    res.status(500).json({ message: "Error al obtener pedidos a proveedor" });
  }
};

export const createSupplierOrder = async (req, res) => {
  try {
    await ensureSupplierOrderItemLotSchema();
    await ensurePaymentScheduleSchema();
    const token = getHeaderToken(req);
    await verifyJWT(token);
    const {
      supplierId,
      date,
      notes,
      items = [],
      paymentInstallments,
      invoiceNumber,
      forceDuplicateInvoice,
    } = req.body || {};

    if (!supplierId || !date || !Array.isArray(items) || items.length === 0) {
      notifyFail("supplier_order.create_failed", "Proveedor, fecha e ítems son requeridos", {
        req,
        httpStatus: 400,
      });
      return res.status(400).json({ message: "Proveedor, fecha e ítems son requeridos" });
    }

    const supplier = await Supplier.findByPk(supplierId);
    if (!supplier) {
      notifyFail("supplier_order.create_failed", "Proveedor no encontrado", { req, httpStatus: 404 });
      return res.status(404).json({ message: "Proveedor no encontrado" });
    }

    const invoiceNumberClean = String(invoiceNumber || "").trim().slice(0, 80) || null;
    if (invoiceNumberClean && !forceDuplicateInvoice) {
      const dup = await findDuplicateSupplierInvoice({
        supplierId,
        invoiceNumber: invoiceNumberClean,
      });
      if (dup) {
        return res.status(409).json({
          code: "DUPLICATE_INVOICE",
          message: `Ya existe la compra #${dup.id} con la factura ${dup.invoiceNumber} de este proveedor. ¿Confirmás registrar otra igual?`,
          existing: dup,
        });
      }
    }

    const discountWarnings = [];
    const orderId = await sequelize.transaction(async (t) => {
      const order = await SupplierOrder.create(
        {
          supplierId: Number(supplierId),
          date: parseCalendarDate(date),
          notes: notes || null,
          invoiceNumber: invoiceNumberClean,
          status: "pendiente",
        },
        { transaction: t }
      );

      for (const row of items) {
        const { payload, roundingNote } = buildItemCreatePayload(order.id, row);
        if (roundingNote) discountWarnings.push(roundingNote);
        const product = await InventoryProduct.findByPk(payload.productId, { transaction: t });
        if (!product) throw new Error(`Producto #${payload.productId} no encontrado`);
        await SupplierOrderItem.create(payload, { transaction: t });
      }
      return order.id;
    });

    if (Array.isArray(paymentInstallments)) {
      await replaceSupplierInstallments(orderId, paymentInstallments || []);
    }

    const full = await SupplierOrder.findByPk(orderId, { include: orderIncludes });
    notifyOk("supplier_order.created", "Pedido a proveedor creado", { supplierOrderId: orderId });
    const [formatted] = await formatSupplierOrdersList([full]);
    res.status(201).json({
      ...formatted,
      warnings: discountWarnings.length ? discountWarnings : undefined,
    });
  } catch (error) {
    console.error("createSupplierOrder:", error);
    notifyFail("supplier_order.create_failed", error.message || "Error al crear pedido a proveedor", {
      error,
      req,
      httpStatus: 400,
    });
    res.status(400).json({ message: error.message || "Error al crear pedido a proveedor" });
  }
};

export const updateSupplierOrder = async (req, res) => {
  try {
    await ensureSupplierOrderItemLotSchema();
    await ensurePaymentScheduleSchema();
    const { id } = req.params;
    const {
      supplierId,
      date,
      notes,
      items,
      receivedAt,
      paidAt,
      paymentInstallments,
      invoiceNumber,
      forceDuplicateInvoice,
    } = req.body || {};
    const order = await SupplierOrder.findByPk(id);
    if (!order) {
      notifyFail("supplier_order.update_failed", `Pedido proveedor #${id} no encontrado`, {
        req,
        httpStatus: 404,
      });
      return res.status(404).json({ message: "Pedido no encontrado" });
    }

    if (invoiceNumber !== undefined && !forceDuplicateInvoice) {
      const invoiceNumberClean = String(invoiceNumber || "").trim().slice(0, 80) || null;
      if (invoiceNumberClean) {
        const dup = await findDuplicateSupplierInvoice({
          supplierId: supplierId || order.supplierId,
          invoiceNumber: invoiceNumberClean,
          excludeOrderId: order.id,
        });
        if (dup) {
          return res.status(409).json({
            code: "DUPLICATE_INVOICE",
            message: `Ya existe la compra #${dup.id} con la factura ${dup.invoiceNumber} de este proveedor. ¿Confirmás guardar con el mismo número?`,
            existing: dup,
          });
        }
      }
    }

    const isReceived = Boolean(order.receivedAt);
    // Corrección manual de fechas (Propietario): no re-dispara movimientos de stock.
    const hasDateOverride = receivedAt !== undefined || paidAt !== undefined;
    const hasPaymentInstallments = paymentInstallments !== undefined;
    const user = await verifyJWT(getHeaderToken(req));
    const isPropietario = user?.loginRol === "Propietario" || user?.loginRol === "Programador";
    if (hasDateOverride) {
      if (!isPropietario) {
        notifyFail("supplier_order.update_failed", "No tenés permiso para editar las fechas de entrega y pago", {
          req,
          httpStatus: 403,
        });
        return res
          .status(403)
          .json({ message: "No tenés permiso para editar las fechas de entrega y pago" });
      }
    }

    /** Propietario: editar ítems/precios de pedido recibido con saldo (modal completo). */
    const wantsReceivedItemsEdit =
      isReceived &&
      !hasDateOverride &&
      Array.isArray(items) &&
      items.length > 0 &&
      isPropietario;

    if (isReceived && !hasDateOverride && !wantsReceivedItemsEdit && !hasPaymentInstallments) {
      notifyFail("supplier_order.update_failed", "No se puede editar un pedido ya recibido", {
        req,
        httpStatus: 400,
      });
      return res.status(400).json({ message: "No se puede editar un pedido ya recibido" });
    }

    if (wantsReceivedItemsEdit) {
      const paidRowsCount = await SupplierOrderPayment.count({
        where: { supplierOrderId: order.id, status: "completed" },
      });
      if (order.paidAt && paidRowsCount === 0) {
        notifyFail(
          "supplier_order.update_failed",
          "Este pedido fue marcado como pagado sin abonos detallados; anulá el pago primero para editarlo",
          { req, httpStatus: 400 }
        );
        return res.status(400).json({
          message:
            "Este pedido fue marcado como pagado sin abonos detallados; anulá el pago primero para editarlo",
        });
      }

      await sequelize.transaction(async (t) => {
        const lockedOrder = await SupplierOrder.findByPk(order.id, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        const oldItems = await SupplierOrderItem.findAll({
          where: { orderId: lockedOrder.id },
          transaction: t,
        });
        const oldQtyByProduct = new Map();
        for (const it of oldItems) {
          const pid = Number(it.productId);
          oldQtyByProduct.set(pid, toNum(oldQtyByProduct.get(pid)) + toNum(it.quantity));
        }

        const normalized = [];
        const newQtyByProduct = new Map();
        const discountWarnings = [];
        for (const row of items) {
          const { payload, roundingNote } = buildItemCreatePayload(lockedOrder.id, row);
          if (roundingNote) discountWarnings.push(roundingNote);
          if (payload.unitPrice < 0) throw new Error("Precio unitario inválido");
          if (row.id != null) payload.id = Number(row.id);
          normalized.push(payload);
          newQtyByProduct.set(
            payload.productId,
            toNum(newQtyByProduct.get(payload.productId)) + payload.quantity
          );
        }
        // Se reutiliza al armar la respuesta (fuera de la transacción).
        req._supplierDiscountWarnings = discountWarnings;

        const allProductIds = new Set([
          ...oldQtyByProduct.keys(),
          ...newQtyByProduct.keys(),
        ]);
        for (const productId of allProductIds) {
          const delta =
            toNum(newQtyByProduct.get(productId)) - toNum(oldQtyByProduct.get(productId));
          if (delta === 0) continue;
          const product = await InventoryProduct.findByPk(productId, { transaction: t });
          if (!product) throw new Error(`Producto #${productId} no encontrado`);
          const stockStoreId =
            lockedOrder.receivedStoreId != null
              ? Number(lockedOrder.receivedStoreId)
              : await resolveReceiveStoreId({}, { transaction: t, requireExplicit: false });
          await applyReceiveQty({
            product,
            qty: delta,
            storeId: stockStoreId,
            transaction: t,
          });
          await InventoryMovement.create(
            {
              productId,
              type: delta > 0 ? "entrada" : "salida",
              reason: delta > 0 ? "ENTRADA_COMPRA" : "AJUSTE_SALIDA",
              quantity: Math.abs(delta),
              description:
                delta > 0
                  ? `Ajuste recepción pedido proveedor #${lockedOrder.id}`
                  : `Ajuste reducción pedido proveedor #${lockedOrder.id}`,
              price: 0,
              referenceType: "supplier_order",
              referenceId: lockedOrder.id,
              createdBy: user.accountId,
              date: lockedOrder.receivedAt || nowApp(),
            },
            { transaction: t }
          );
        }

        await lockedOrder.update(
          {
            ...(supplierId != null ? { supplierId: Number(supplierId) } : {}),
            ...(date ? { date: parseCalendarDate(date) } : {}),
            ...(notes !== undefined ? { notes: notes || null } : {}),
            ...(invoiceNumber !== undefined
              ? { invoiceNumber: String(invoiceNumber || "").trim().slice(0, 80) || null }
              : {}),
          },
          { transaction: t }
        );

        await replaceOrderItemsPreservingLinks(lockedOrder.id, normalized, t);
        await recalcOrderAndGroupsAfterItemsChange(lockedOrder, t);
      });

      const full = await SupplierOrder.findByPk(id, { include: orderIncludes });
      if (paymentInstallments !== undefined) {
        const [formattedPay] = await formatSupplierOrdersList([full]);
        await syncSupplierInstallmentsPreservingPaid(
          id,
          paymentInstallments,
          formattedPay?.paidAmount || 0,
        );
      }
      notifyOk("supplier_order.updated", `Pedido proveedor #${id} (corrección post-recibo)`, {
        supplierOrderId: Number(id),
      });
      {
        const [formattedOut] = await formatSupplierOrdersList([full]);
        const warnings = req._supplierDiscountWarnings;
        return res.json({
          ...formattedOut,
          warnings: warnings?.length ? warnings : undefined,
        });
      }
    }

    const discountWarnings = [];
    await sequelize.transaction(async (t) => {
      await order.update(
        {
          ...(!isReceived && supplierId != null ? { supplierId: Number(supplierId) } : {}),
          ...(!isReceived && date ? { date: parseCalendarDate(date) } : {}),
          ...(!isReceived && notes !== undefined ? { notes: notes || null } : {}),
          ...(invoiceNumber !== undefined
            ? { invoiceNumber: String(invoiceNumber || "").trim().slice(0, 80) || null }
            : {}),
          ...(receivedAt !== undefined ? { receivedAt: receivedAt ? new Date(receivedAt) : null } : {}),
          ...(paidAt !== undefined ? { paidAt: paidAt ? new Date(paidAt) : null } : {}),
        },
        { transaction: t }
      );

      if (paidAt !== undefined && paidAt) {
        await syncSupplierOrderFinanceDates(Number(id), paidAt, t);
      }

      if (!isReceived && Array.isArray(items)) {
        const normalized = [];
        for (const row of items) {
          const { payload, roundingNote } = buildItemCreatePayload(order.id, row);
          if (roundingNote) discountWarnings.push(roundingNote);
          if (row.id != null) payload.id = Number(row.id);
          normalized.push(payload);
        }
        await replaceOrderItemsPreservingLinks(order.id, normalized, t);
        await recalcOrderAndGroupsAfterItemsChange(order, t);
      } else if (hasDateOverride) {
        await syncSupplierOrderGroupsForOrderIds([order.id], t);
      }
    });

    if (date && paidAt === undefined) {
      const paidCheck = await SupplierOrder.findByPk(id);
      if (paidCheck?.paidAt) {
        await sequelize.transaction(async (t) => {
          await syncSupplierOrderFinanceDates(Number(id), date, t);
          await paidCheck.update({ paidAt: new Date(date) }, { transaction: t });
        });
      }
    }

    const full = await SupplierOrder.findByPk(id, { include: orderIncludes });
    if (paymentInstallments !== undefined) {
      const [formattedPay] = await formatSupplierOrdersList([full]);
      await syncSupplierInstallmentsPreservingPaid(
        id,
        paymentInstallments,
        formattedPay?.paidAmount || 0,
      );
    }
    notifyOk("supplier_order.updated", `Pedido proveedor #${id}`, { supplierOrderId: Number(id) });
    {
      const [formattedOut] = await formatSupplierOrdersList([full]);
      res.json({
        ...formattedOut,
        warnings: discountWarnings.length ? discountWarnings : undefined,
      });
    }
  } catch (error) {
    console.error("updateSupplierOrder:", error);
    notifyFail("supplier_order.update_failed", error.message || "Error al actualizar pedido", {
      error,
      req,
      httpStatus: 400,
    });
    res.status(400).json({ message: error.message || "Error al actualizar pedido" });
  }
};

/**
 * POST /supplier-orders/assign-item-packs
 * Solo escribe packKey/packName en líneas (sin tocar qty/precios/stock).
 * Body: { assignments: [{ itemId, packKey, packName }] }
 */
export const assignSupplierOrderItemPacks = async (req, res) => {
  try {
    await ensureSupplierOrderItemLotSchema();
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    const canManage = ["Administrador", "Propietario", "Programador"].includes(user?.loginRol);
    if (!canManage) {
      return res.status(403).json({ message: "No tenés permiso para armar pacas" });
    }

    const raw = Array.isArray(req.body?.assignments) ? req.body.assignments : [];
    if (!raw.length) {
      return res.status(400).json({ message: "Sin asignaciones de paca" });
    }

    const assignments = [];
    for (const row of raw) {
      const itemId = Number(row?.itemId ?? row?.id);
      if (!Number.isFinite(itemId) || itemId <= 0) continue;
      let packFields;
      try {
        packFields = itemPackLotFields({
          packKey: row.packKey,
          packName: row.packName,
        });
      } catch (err) {
        return res.status(400).json({ message: err.message || "Paca inválida" });
      }
      if (!packFields.packKey && !packFields.packName) {
        return res.status(400).json({
          message: `La asignación del ítem #${itemId} necesita packKey o packName`,
        });
      }
      assignments.push({
        itemId,
        packKey: packFields.packKey,
        packName: packFields.packName,
      });
    }
    if (!assignments.length) {
      return res.status(400).json({ message: "Sin asignaciones válidas" });
    }

    const result = await sequelize.transaction(async (t) => {
      const itemIds = assignments.map((a) => a.itemId);
      const items = await SupplierOrderItem.findAll({
        where: { id: { [Op.in]: itemIds } },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const byId = new Map(items.map((it) => [Number(it.id), it]));
      const missing = itemIds.filter((id) => !byId.has(id));
      if (missing.length) {
        return {
          status: 404,
          body: { message: `Ítems no encontrados: ${missing.join(", ")}` },
        };
      }

      const orderIds = new Set();
      for (const a of assignments) {
        const it = byId.get(a.itemId);
        it.packKey = a.packKey;
        it.packName = a.packName;
        await it.save({ transaction: t });
        orderIds.add(Number(it.orderId));
      }

      await syncSupplierOrderGroupsForOrderIds([...orderIds], t);
      return {
        status: 200,
        body: {
          ok: true,
          updated: assignments.length,
          orderIds: [...orderIds],
        },
      };
    });

    if (result.status >= 400) {
      notifyFail(
        "supplier_order.assign_packs_failed",
        result.body?.message || "Error armando pacas",
        { req, httpStatus: result.status },
      );
    } else {
      notifyOk("supplier_order.assign_packs", `Pacas asignadas (${result.body.updated})`, {
        updated: result.body.updated,
      });
    }
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error("assignSupplierOrderItemPacks:", error);
    notifyFail("supplier_order.assign_packs_failed", "Error armando pacas", {
      error,
      req,
      httpStatus: 500,
    });
    return res.status(500).json({ message: error.message || "Error armando pacas" });
  }
};

/** POST /supplier-orders/:id/items — agregar línea a pedido proveedor (pendiente o recibido para Propietario/Programador). */
export const addSupplierOrderItem = async (req, res) => {
  try {
    await ensureSupplierOrderItemLotSchema();
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    const isPrivileged = ["Administrador", "Propietario", "Programador"].includes(user?.loginRol);
    if (!isPrivileged) {
      notifyFail("supplier_order.item_add_failed", "No tenés permiso para agregar productos al pedido", {
        req,
        httpStatus: 403,
      });
      return res.status(403).json({
        message: "No tenés permiso para agregar productos al pedido",
      });
    }

    const order = await SupplierOrder.findByPk(req.params.id);
    if (!order) {
      notifyFail("supplier_order.item_add_failed", `Pedido proveedor #${req.params.id} no encontrado`, {
        req,
        httpStatus: 404,
      });
      return res.status(404).json({ message: "Pedido no encontrado" });
    }
    const isPropietario = ["Propietario", "Programador"].includes(user?.loginRol);
    if (order.receivedAt && !isPropietario) {
      notifyFail("supplier_order.item_add_failed", "No se pueden agregar productos a un pedido ya recibido", {
        req,
        httpStatus: 400,
      });
      return res.status(400).json({ message: "No se pueden agregar productos a un pedido ya recibido" });
    }

    const productId = Number(req.body?.productId);
    const quantity = toNum(req.body?.quantity);
    const unitPrice = toNum(req.body?.unitPrice ?? req.body?.price, -1);
    if (!productId || quantity <= 0) {
      notifyFail("supplier_order.item_add_failed", "Producto y cantidad válidos son requeridos", {
        req,
        httpStatus: 400,
      });
      return res.status(400).json({ message: "Producto y cantidad válidos son requeridos" });
    }
    if (unitPrice < 0) {
      notifyFail("supplier_order.item_add_failed", "Precio unitario inválido", { req, httpStatus: 400 });
      return res.status(400).json({ message: "Precio unitario inválido" });
    }

    const product = await InventoryProduct.findByPk(productId);
    if (!product) {
      notifyFail("supplier_order.item_add_failed", "Producto no encontrado", { req, httpStatus: 404 });
      return res.status(404).json({ message: "Producto no encontrado" });
    }

    const item = await sequelize.transaction(async (t) => {
      const lockedOrder = await SupplierOrder.findByPk(order.id, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      const paidRowsCount = await SupplierOrderPayment.count({
        where: { supplierOrderId: lockedOrder.id, status: "completed" },
        transaction: t,
      });
      if (lockedOrder.paidAt && paidRowsCount === 0) {
        const err = new Error(
          "Este pedido fue marcado como pagado sin abonos detallados; anulá el pago primero"
        );
        err.statusCode = 400;
        throw err;
      }

      const created = await SupplierOrderItem.create(
        {
          orderId: lockedOrder.id,
          productId,
          quantity,
          unitPrice: unitPrice >= 0 ? unitPrice : toNum(product.distributorPrice ?? product.price, 0),
          discount: Math.max(0, toNum(req.body?.discount, 0)),
          taxRate: Math.max(0, toNum(req.body?.taxRate, 0)),
        },
        { transaction: t }
      );

      if (lockedOrder.receivedAt) {
        const stockStoreId =
          lockedOrder.receivedStoreId != null
            ? Number(lockedOrder.receivedStoreId)
            : await resolveReceiveStoreId({}, { transaction: t, requireExplicit: false });
        await applyReceiveQty({
          product,
          qty: quantity,
          storeId: stockStoreId,
          transaction: t,
        });
        await InventoryMovement.create(
          {
            productId,
            type: "entrada",
            reason: "ENTRADA_COMPRA",
            quantity,
            description: `Ajuste recepción pedido proveedor #${lockedOrder.id}`,
            price: 0,
            referenceType: "supplier_order",
            referenceId: lockedOrder.id,
            createdBy: user.accountId,
            date: lockedOrder.receivedAt || nowApp(),
          },
          { transaction: t }
        );
      }

      await recalcOrderAndGroupsAfterItemsChange(lockedOrder, t);
      return created;
    });

    const full = await SupplierOrder.findByPk(order.id, { include: orderIncludes });
    notifyOk("supplier_order.item_added", `Ítem pedido proveedor #${req.params.id}`, {
      supplierOrderId: order.id,
      itemId: item.id,
    });
    res.status(201).json({
      message: "Producto agregado al pedido",
      item,
      order: (await formatSupplierOrdersList([full]))[0],
    });
  } catch (error) {
    console.error("addSupplierOrderItem:", error);
    notifyFail("supplier_order.item_add_failed", error.message || "Error al agregar producto", {
      error,
      req,
      httpStatus: 500,
    });
    res.status(500).json({ message: error.message || "Error al agregar producto" });
  }
};

/**
 * Revierte el stock ingresado al recibir la compra (Propietario / correcciones).
 * Descuenta ERP_store_stocks, anula movimientos ENTRADA_COMPRA y ajusta lotes.
 */
async function reverseReceivedStockForSupplierOrder(order, user, transaction) {
  const items = await SupplierOrderItem.findAll({
    where: { orderId: order.id },
    transaction,
  });
  const storeId =
    order.receivedStoreId != null && Number(order.receivedStoreId) > 0
      ? Number(order.receivedStoreId)
      : await getDefaultStockStoreId({ transaction });

  const qtyByBatchId = new Map();
  for (const item of items) {
    const qty = toNum(item.quantity);
    if (qty <= 0 || !item.productId) continue;
    const product = await InventoryProduct.findByPk(item.productId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!product) continue;
    await applyReceiveQty({
      product,
      qty: -qty,
      storeId,
      transaction,
    });
    await InventoryMovement.create(
      {
        productId: product.id,
        type: "ajuste",
        reason: "AJUSTE_SALIDA",
        quantity: qty,
        description: `Eliminación compra #${order.id}: reversión de recepción`,
        referenceType: "supplier_order",
        referenceId: order.id,
        createdBy: user?.accountId || 0,
        date: nowApp(),
      },
      { transaction },
    );
    const bid = Number(item.inventoryBatchId);
    if (Number.isFinite(bid) && bid > 0) {
      qtyByBatchId.set(bid, toNum(qtyByBatchId.get(bid)) + qty);
    }
  }

  // Movimientos de entrada de esta compra (ya no aplica el pedido)
  await InventoryMovement.destroy({
    where: {
      referenceType: "supplier_order",
      referenceId: order.id,
      reason: "ENTRADA_COMPRA",
    },
    transaction,
  });

  const batchIds = [...qtyByBatchId.keys()];
  if (batchIds.length) {
    await InventoryMovement.destroy({
      where: {
        referenceType: "inventory_batch",
        referenceId: { [Op.in]: batchIds },
        reason: "ENTRADA_COMPRA",
      },
      transaction,
    });
    for (const batchId of batchIds) {
      const batch = await InventoryBatch.findByPk(batchId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!batch) continue;
      const reverseQty = toNum(qtyByBatchId.get(batchId));
      const initial = toNum(batch.quantityInitial);
      const remaining = toNum(batch.quantityRemaining);
      // Lote sin consumo posterior: eliminarlo completo.
      if (Math.abs(initial - remaining) < 1e-6 && Math.abs(initial - reverseQty) < 1e-6) {
        await batch.destroy({ transaction });
        continue;
      }
      const nextRemaining = Math.max(0, remaining - reverseQty);
      const nextInitial = Math.max(0, initial - reverseQty);
      if (nextRemaining <= 1e-9 && nextInitial <= 1e-9) {
        await batch.destroy({ transaction });
      } else {
        await batch.update(
          {
            quantityInitial: nextInitial,
            quantityRemaining: nextRemaining,
            status: nextRemaining <= 0 ? "exhausted" : batch.status,
            notes: `${batch.notes || ""} · anulado al borrar compra #${order.id}`.trim(),
          },
          { transaction },
        );
      }
    }
  }
}

export const deleteSupplierOrder = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);

    const order = await SupplierOrder.findByPk(req.params.id, {
      include: [{ model: SupplierOrderItem, as: "ERP_supplier_order_items" }],
    });
    if (!order) {
      notifyFail("supplier_order.delete_failed", `Pedido proveedor #${req.params.id} no encontrado`, {
        req,
        httpStatus: 404,
      });
      return res.status(404).json({ message: "Pedido no encontrado" });
    }

    const wasReceived = Boolean(order.receivedAt);
    if (wasReceived && !canFinanceCascadeCorrection(user)) {
      return res.status(400).json({
        message:
          "Esta compra ya ingresó mercadería. Solo Propietario (o Admin con correcciones) puede borrarla y devolver el stock.",
      });
    }

    const hasFinance = Boolean(order.paidAt || order.receivedAt);
    if (hasFinance && !canFinanceCascadeCorrection(user)) {
      notifyFail("supplier_order.delete_failed", "No se puede eliminar un pedido con pago o recepción", {
        req,
        httpStatus: 403,
      });
      return res.status(403).json({
        message: "Anule el pago primero o use Admin/Propietario con correcciones financieras activas",
      });
    }

    await sequelize.transaction(async (t) => {
      if (wasReceived) {
        await reverseReceivedStockForSupplierOrder(order, user, t);
      }
      if (hasFinance) {
        await cleanupSupplierOrderFinance(order.id, t);
      }

      // Desvincular y recalcular cualquier grupo de pago que contenga este pedido
      await SupplierPackItem.destroy({ where: { supplierOrderId: order.id }, transaction: t });
      const activeGroups = await SupplierPack.findAll({
        where: { kind: "order_group", status: { [Op.ne]: "cancelled" } },
        transaction: t,
      });
      const affectedGroups = [];
      for (const pack of activeGroups) {
        const members = memberOrderIdsOfPack(pack);
        if (!members.includes(Number(order.id))) continue;
        const nextMembers = members.filter((mid) => mid !== Number(order.id));
        pack.memberOrderIds = JSON.stringify(nextMembers);
        await pack.save({ transaction: t });
        affectedGroups.push(pack);
      }

      await SupplierOrderItem.destroy({ where: { orderId: order.id }, transaction: t });
      await order.destroy({ transaction: t });

      for (const pack of affectedGroups) {
        const nextMembers = memberOrderIdsOfPack(pack);
        if (nextMembers.length === 0) {
          pack.packAmount = 0;
          pack.status = "cancelled";
          await pack.save({ transaction: t });
        } else {
          await persistLiveOrderGroup(pack, t);
        }
      }
    });

    notifyOk("supplier_order.deleted", `Pedido proveedor #${req.params.id}`, {
      supplierOrderId: Number(req.params.id),
    });
    res.json({
      message: wasReceived
        ? "Compra eliminada: se revirtió el stock ingresado y los egresos/abonos vinculados"
        : "Pedido a proveedor eliminado (egresos/abonos vinculados eliminados si existían)",
    });
  } catch (error) {
    console.error("deleteSupplierOrder:", error);
    notifyFail("supplier_order.delete_failed", `Error al eliminar pedido #${req.params.id}`, {
      error,
      req,
      httpStatus: 500,
    });
    res.status(500).json({
      message: error.message || "Error al eliminar pedido",
    });
  }
};

export const unmarkSupplierOrderPaid = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);

    if (!canFinanceCascadeCorrection(user)) {
      notifyFail("supplier_order.unmark_paid_failed", "No tiene permiso para anular pagos", {
        req,
        httpStatus: 403,
      });
      return res.status(403).json({
        message: "Solo Admin (con config activa) o Propietario pueden anular un pago a proveedor",
      });
    }

    const order = await SupplierOrder.findByPk(req.params.id, { include: orderIncludes });
    if (!order) {
      notifyFail("supplier_order.unmark_paid_failed", `Pedido proveedor #${req.params.id} no encontrado`, {
        req,
        httpStatus: 404,
      });
      return res.status(404).json({ message: "Pedido no encontrado" });
    }
    if (!order.paidAt) {
      return res.status(400).json({ message: "El pedido no está marcado como pagado" });
    }

    await sequelize.transaction(async (t) => {
      await cleanupSupplierOrderFinance(order.id, t);
      order.paidAt = null;
      order.paymentMethod = null;
      order.financeExpenseId = null;
      await order.save({ transaction: t });
      await syncSupplierOrderGroupsForOrderIds([order.id], t);
    });

    const full = await SupplierOrder.findByPk(order.id, { include: orderIncludes });
    notifyOk("supplier_order.unmark_paid", `Pago anulado pedido proveedor #${req.params.id}`, {
      supplierOrderId: order.id,
    });
    res.json((await formatSupplierOrdersList([full]))[0]);
  } catch (error) {
    console.error("unmarkSupplierOrderPaid:", error);
    notifyFail("supplier_order.unmark_paid_failed", "Error al anular pago del pedido", {
      error,
      req,
      httpStatus: 500,
    });
    res.status(500).json({ message: "Error al anular pago del pedido" });
  }
};

export const markSupplierOrderReceived = async (req, res) => {
  try {
    await ensureSupplierOrderItemLotSchema();
    await ensureInventoryBatchesSchema();
    await ensureStoreLocationKindEnum();
    // Corrige locales llamados "Bodega*" mal tipados como vitrina.
    await ensureBodegaStore();
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    const order = await SupplierOrder.findByPk(req.params.id, {
      include: [{ model: SupplierOrderItem, as: "ERP_supplier_order_items" }],
    });
    if (!order) {
      notifyFail("supplier_order.mark_received_failed", `Pedido proveedor #${req.params.id} no encontrado`, {
        req,
        httpStatus: 404,
      });
      return res.status(404).json({ message: "Pedido no encontrado" });
    }
    if (order.receivedAt) {
      notifyFail("supplier_order.mark_received_failed", "El pedido ya fue marcado como recibido", {
        req,
        httpStatus: 400,
      });
      return res.status(400).json({ message: "El pedido ya fue marcado como recibido" });
    }
    if (order.peerAcceptStatus === "pending_accept") {
      notifyFail(
        "supplier_order.mark_received_failed",
        "Debés aceptar y enlazar los productos del pedido enlazado antes de recibirlo",
        { req, httpStatus: 400 },
      );
      return res.status(400).json({
        message:
          "Este pedido llegó del sistema enlazado: aceptalo y enlazá los productos antes de marcarlo como recibido",
      });
    }
    const unmapped = (order.ERP_supplier_order_items || []).filter((it) => !it.productId);
    if (unmapped.length) {
      return res.status(400).json({
        message: `Hay ${unmapped.length} ítem(s) sin producto local. Enlazalos antes de recibir el pedido.`,
      });
    }

    const receivedAt = resolveSupplierOrderReceiveDate({
      receivedAt: req.body?.receivedAt,
      order,
    });

    await sequelize.transaction(async (t) => {
      const receiveStoreId = await resolveReceiveStoreId(req.body || {}, {
        transaction: t,
        requireExplicit: isMultiStockEnabled(),
      });
      const items = order.ERP_supplier_order_items || [];

      // Agrupar líneas con vencimiento → 1 lote por (producto + paca + lote + fechas).
      const batchGroups = new Map();
      const plainItems = [];

      for (const item of items) {
        const qty = toNum(item.quantity);
        if (qty <= 0) continue;
        const expiresAt = parseDayOnly(item.expiresAt);
        if (expiresAt) {
          const key = [
            item.productId,
            item.packKey || "",
            item.lotCode || "",
            expiresAt,
            parseDayOnly(item.manufacturedAt) || "",
          ].join("|");
          if (!batchGroups.has(key)) {
            batchGroups.set(key, {
              productId: item.productId,
              packKey: item.packKey || null,
              packName: item.packName || null,
              lotCode: item.lotCode || null,
              expiresAt,
              manufacturedAt: parseDayOnly(item.manufacturedAt),
              quantity: 0,
              unitPriceSum: 0,
              itemIds: [],
            });
          }
          const g = batchGroups.get(key);
          g.quantity += qty;
          g.unitPriceSum += lineNet(item);
          g.itemIds.push(item.id);
        } else {
          plainItems.push(item);
        }
      }

      for (const g of batchGroups.values()) {
        const product = await InventoryProduct.findByPk(g.productId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!product) continue;

        const batch = await InventoryBatch.create(
          {
            productId: g.productId,
            storeId: receiveStoreId || null,
            code: g.lotCode,
            quantityInitial: g.quantity,
            quantityRemaining: g.quantity,
            expiresAt: g.expiresAt,
            manufacturedAt: g.manufacturedAt,
            receivedAt,
            notes: g.packName
              ? `Paca «${g.packName}» · pedido proveedor #${order.id}`
              : `Pedido proveedor #${order.id}`,
            status: "active",
            createdBy: user.accountId,
          },
          { transaction: t },
        );

        await applyReceiveQty({
          product,
          qty: g.quantity,
          storeId: receiveStoreId,
          transaction: t,
        });

        await InventoryMovement.create(
          {
            productId: product.id,
            type: "entrada",
            reason: "ENTRADA_COMPRA",
            quantity: g.quantity,
            description: g.lotCode
              ? `Recepción pedido #${order.id} · lote ${g.lotCode} (vence ${g.expiresAt})`
              : `Recepción pedido #${order.id} · lote #${batch.id} (vence ${g.expiresAt})`,
            price: g.unitPriceSum,
            referenceType: "inventory_batch",
            referenceId: batch.id,
            createdBy: user.accountId,
            date: receivedAt,
          },
          { transaction: t },
        );

        await SupplierOrderItem.update(
          { inventoryBatchId: batch.id },
          { where: { id: { [Op.in]: g.itemIds } }, transaction: t },
        );
        // Precio del genérico se confirma en Recetas (alerta / modal), no al recibir.
      }

      for (const item of plainItems) {
        const product = await InventoryProduct.findByPk(item.productId, { transaction: t });
        if (!product) continue;
        const qty = toNum(item.quantity);
        if (qty <= 0) continue;

        await applyReceiveQty({
          product,
          qty,
          storeId: receiveStoreId,
          transaction: t,
        });

        await InventoryMovement.create(
          {
            productId: product.id,
            type: "entrada",
            reason: "ENTRADA_COMPRA",
            quantity: qty,
            description: `Recepción pedido proveedor #${order.id}`,
            price: lineNet(item),
            referenceType: "supplier_order",
            referenceId: order.id,
            createdBy: user.accountId,
            date: receivedAt,
          },
          { transaction: t },
        );

        // Precio del genérico se confirma en Recetas (alerta / modal), no al recibir.
      }

      order.receivedAt = receivedAt;
      order.status = "recibido";
      if (receiveStoreId) order.receivedStoreId = receiveStoreId;
      await order.save({ transaction: t });
    });

    const full = await SupplierOrder.findByPk(order.id, { include: orderIncludes });
    notifyOk("supplier_order.mark_received", `Pedido recibido #${req.params.id}`, {
      supplierOrderId: order.id,
    });
    res.json((await formatSupplierOrdersList([full]))[0]);
  } catch (error) {
    console.error("markSupplierOrderReceived:", error);
    notifyFail("supplier_order.mark_received_failed", "Error al marcar pedido como recibido", {
      error,
      req,
      httpStatus: 500,
    });
    res.status(500).json({ message: error.message || "Error al marcar pedido como recibido" });
  }
};

export const markSupplierOrderPaid = async (req, res) => {
  try {
    const token = getHeaderToken(req);
    const user = await verifyJWT(token);
    const { paymentMethod = "efectivo", paidAt } = req.body || {};

    const order = await SupplierOrder.findByPk(req.params.id, {
      include: [
        { model: Supplier, as: "ERP_supplier" },
        { model: SupplierOrderItem, as: "ERP_supplier_order_items" },
      ],
    });
    if (!order) {
      notifyFail("supplier_order.mark_paid_failed", `Pedido proveedor #${req.params.id} no encontrado`, {
        req,
        httpStatus: 404,
      });
      return res.status(404).json({ message: "Pedido no encontrado" });
    }
    if (order.paidAt) {
      notifyFail("supplier_order.mark_paid_failed", "El pedido ya fue marcado como pagado", {
        req,
        httpStatus: 400,
      });
      return res.status(400).json({ message: "El pedido ya fue marcado como pagado" });
    }

    const instMap = await loadSupplierInstallmentsMap([order.id]);
    const firstInstallmentDueDate = (instMap.get(order.id) || [])[0]?.dueDate || null;
    const payDate = resolveSupplierOrderPayDate({
      paidAt,
      order,
      installmentDueDate: firstInstallmentDueDate,
    });
    const total = orderTotal(order.ERP_supplier_order_items || []);
    const supplierName = order.ERP_supplier?.name || "Proveedor";

    await sequelize.transaction(async (t) => {
      await SupplierOrderPayment.sync();

      const alreadyPaid = await SupplierOrderPayment.sum("amount", {
        where: { supplierOrderId: order.id, status: "completed" },
        transaction: t,
      });
      const remaining = Math.max(0, Number((total - toNum(alreadyPaid)).toFixed(2)));
      if (remaining <= 0.009) {
        order.paidAt = payDate;
        order.paymentMethod = paymentMethod;
        await order.save({ transaction: t });
        return;
      }

      const expense = await Expense.create(
        {
          date: payDate,
          amount: Number(remaining.toFixed(2)),
          concept: `Pago pedido proveedor #${order.id} — ${supplierName}`,
          category: "Compras",
          referenceType: "supplier_order_payment",
          referenceId: order.id,
          counterpartyName: supplierName,
          createdBy: user.accountId,
          status: "paid",
        },
        { transaction: t }
      );

      await SupplierOrderPayment.create(
        {
          supplierOrderId: order.id,
          supplierId: order.supplierId,
          date: payDate,
          amount: Number(remaining.toFixed(2)),
          method: paymentMethod,
          note: `Liquidación pedido #${order.id}`,
          status: "completed",
          expenseId: expense.id,
          createdBy: user.accountId,
        },
        { transaction: t }
      );

      order.paidAt = payDate;
      order.paymentMethod = paymentMethod;
      order.financeExpenseId = expense.id;
      await order.save({ transaction: t });
      await syncSupplierOrderGroupsForOrderIds([order.id], t);
    });

    const full = await SupplierOrder.findByPk(order.id, { include: orderIncludes });
    notifyOk("supplier_order.mark_paid", `Pedido proveedor pagado #${req.params.id}`, {
      supplierOrderId: order.id,
    });
    res.json((await formatSupplierOrdersList([full]))[0]);
  } catch (error) {
    console.error("markSupplierOrderPaid:", error);
    notifyFail("supplier_order.mark_paid_failed", "Error al marcar pedido como pagado", {
      error,
      req,
      httpStatus: 500,
    });
    res.status(500).json({ message: "Error al marcar pedido como pagado" });
  }
};
