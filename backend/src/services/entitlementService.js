/**
 * Suscripción local: leída por el frontend; escrita por el gestor (push) o pull manual.
 */
import crypto from "crypto";
import axios from "axios";
import { AppEntitlement } from "../models/AppEntitlement.js";
import { subscription as gestorConfig } from "../config/subscription-api.js";
import { updateAppSettings } from "./appSettingsService.js";
import { SYSTEM_VERSION } from "../config/systemVersion.js";
import {
  bumpSessionInvalidBefore,
  refreshSessionInvalidBeforeCache,
} from "./sessionInvalidation.js";

const GESTOR_SYNC_SECRET = process.env.GESTOR_SYNC_SECRET || "";
const UPDATE_TICKET_TTL_MS = 15 * 60 * 1000;

const EMPTY = {
  maintenance: false,
  updating: false,
  update_force: true,
  update_available: false,
  update_force_logout: false,
  update_scheduled_at: null,
  subscribed: false,
  features: [],
  subscription: null,
};

function normalizeScheduledAt(raw) {
  if (raw == null || raw === "") return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/** MySQL/SQLite a veces devuelve JSON como string. */
function coerceJson(value) {
  if (value == null) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value === "object") return value;
  return null;
}

function normalizeFeatures(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f) => f && typeof f === "object" && f.key)
    .map((f) => ({
      key: String(f.key),
      name: f.name != null ? String(f.name) : String(f.key),
      status: f.status != null ? String(f.status) : "planned",
    }));
}

function normalizePayload(body) {
  const parsed = coerceJson(body);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const subscribed = Boolean(parsed.subscribed);
  const maintenance = Boolean(parsed.maintenance);
  const update_force =
    parsed.update_force === false || parsed.update_force === 0 ? false : true;
  const update_available = Boolean(parsed.update_available);
  const update_force_logout = Boolean(parsed.update_force_logout);
  // Solo bloquear si viene forzada
  const updating = Boolean(parsed.updating) && update_force;
  const update_scheduled_at = normalizeScheduledAt(parsed.update_scheduled_at);
  const subscription = parsed.subscription ?? null;
  const features = normalizeFeatures(parsed.features);
  return {
    maintenance,
    updating,
    update_force,
    update_available: update_available || (Boolean(parsed.updating) && !update_force),
    update_force_logout,
    update_scheduled_at,
    subscribed,
    subscription,
    features,
  };
}

/** Quita módulos/secciones ocultos antes de exponer al frontend. */
function stripHiddenFromSubscription(subscription) {
  if (!subscription || typeof subscription !== "object") return subscription;
  const modules = Array.isArray(subscription.modules)
    ? subscription.modules
    : [];
  const filtered = modules
    .filter((m) => m && m.status !== "hidden")
    .map((m) => ({
      ...m,
      sections: Array.isArray(m.sections)
        ? m.sections.filter((s) => s && s.status !== "hidden")
        : [],
    }));
  return { ...subscription, modules: filtered };
}

function stripHiddenFeatures(features) {
  if (!Array.isArray(features)) return [];
  return features.filter((f) => f && f.status !== "hidden");
}

function featureIsUnlocked(status) {
  return status === "active" || status === "developer";
}

/**
 * Side-effects: el gestor BLOQUEA / DESBLOQUEA; no enciende la opción por el cliente.
 * - multi_stock bloqueado → fuerza multiStockEnabled=false
 * - multi_stock desbloqueado → no toca el flag (el cliente lo activa en Configuración)
 */
async function applyFeatureSideEffects(features) {
  if (!Array.isArray(features)) return;

  const multi = features.find((f) => f && f.key === "multi_stock");
  if (!multi) return;

  if (!featureIsUnlocked(multi.status)) {
    await updateAppSettings({ multiStockEnabled: false });
  }
}

async function getEntitlementRow() {
  const [row] = await AppEntitlement.findOrCreate({
    where: { id: 1 },
    defaults: {
      id: 1,
      payload: { ...EMPTY },
      source: "bootstrap",
      syncedAt: null,
      updateTicket: null,
      sessionInvalidBefore: null,
    },
  });
  return row;
}

export async function getEntitlementResponse() {
  const row = await AppEntitlement.findByPk(1);
  if (!row?.payload) return { ...EMPTY };

  const payload = coerceJson(row.payload) || EMPTY;
  const update_force =
    payload.update_force === false || payload.update_force === 0 ? false : true;
  const out = {
    maintenance: Boolean(payload.maintenance),
    updating: Boolean(payload.updating) && update_force,
    update_force,
    update_available:
      Boolean(payload.update_available) ||
      (Boolean(payload.updating) && !update_force),
    update_force_logout: Boolean(payload.update_force_logout),
    update_scheduled_at: normalizeScheduledAt(payload.update_scheduled_at),
    subscribed: Boolean(payload.subscribed),
    features: stripHiddenFeatures(normalizeFeatures(payload.features)),
    subscription: stripHiddenFromSubscription(payload.subscription ?? null),
    reported_version: payload.reported_version
      ? String(payload.reported_version)
      : null,
    meta: {
      source: row.source,
      syncedAt: row.syncedAt,
    },
  };

  if (out.subscription?.expires_at) {
    const expired = new Date(out.subscription.expires_at) < new Date();
    if (expired && out.subscription.status === "ACTIVE") {
      out.subscribed = false;
    }
  }

  return out;
}

export async function saveEntitlement(rawPayload, source = "gestor_push") {
  const payload = normalizePayload(rawPayload);
  if (!payload) {
    throw Object.assign(new Error("Payload de suscripción inválido"), {
      status: 400,
    });
  }

  const row = await getEntitlementRow();
  // Preservar reported_version local si el push no trae uno
  const prev = coerceJson(row.payload) || {};
  if (payload.reported_version == null && prev.reported_version != null) {
    payload.reported_version = prev.reported_version;
  }

  await row.update({
    payload,
    source,
    syncedAt: new Date(),
  });

  try {
    await applyFeatureSideEffects(payload.features);
  } catch (err) {
    console.error("[entitlement] applyFeatureSideEffects:", err?.message || err);
  }

  return getEntitlementResponse();
}

/** Al arrancar: las 3 apps usan un solo local (multistock off). */
export async function enforceEntitlementSideEffectsOnBoot() {
  try {
    await updateAppSettings({ multiStockEnabled: false });
  } catch (err) {
    console.error("[entitlement] enforceEntitlementSideEffectsOnBoot:", err?.message || err);
  }
}

function newUpdateTicket({ targetVersion, forceLogout }) {
  return {
    value: crypto.randomBytes(24).toString("hex"),
    expiresAt: new Date(Date.now() + UPDATE_TICKET_TTL_MS).toISOString(),
    targetVersion: targetVersion ? String(targetVersion).trim().slice(0, 40) : null,
    forceLogout: Boolean(forceLogout),
  };
}

function ticketIsValid(stored, presented) {
  if (!stored?.value || !presented) return false;
  if (String(stored.value) !== String(presented)) return false;
  const exp = Date.parse(stored.expiresAt || "");
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  return true;
}

/**
 * Usuario aceptó «Actualizar ahora».
 * Marca updating=true, genera ticket one-shot y pide deploy al gestor.
 * NO invalida sesiones aquí.
 */
export async function requestUpdateApply({ targetVersion } = {}) {
  const current = await getEntitlementResponse();
  const row = await getEntitlementRow();
  const prev = coerceJson(row.payload) || { ...EMPTY };

  const ticket = newUpdateTicket({
    targetVersion: targetVersion || null,
    forceLogout: Boolean(current.update_force_logout),
  });

  const nextPayload = {
    ...prev,
    maintenance: Boolean(current.maintenance),
    updating: true,
    update_force:
      current.update_force === false || current.update_force === 0 ? false : true,
    update_available: Boolean(current.update_available),
    update_force_logout: Boolean(current.update_force_logout),
    update_scheduled_at: current.update_scheduled_at,
    subscribed: Boolean(current.subscribed),
    features: current.features || [],
    subscription: current.subscription ?? null,
  };
  // Si no era forzada, igual marcamos updating para el overlay
  if (!nextPayload.update_force) {
    nextPayload.updating = true;
    nextPayload.update_available = true;
  }

  await row.update({
    payload: nextPayload,
    source: "update_apply",
    syncedAt: new Date(),
    updateTicket: ticket,
  });

  let gestor = { ok: true, skipped: true, reason: "no_gestor_secret" };
  if (GESTOR_SYNC_SECRET) {
    const url = `${String(gestorConfig.api).replace(/\/$/, "")}/apps/update-apply`;
    try {
      const { data } = await axios.post(
        url,
        {},
        {
          headers: {
            Authorization: `Bearer ${GESTOR_SYNC_SECRET}`,
            "Content-Type": "application/json",
          },
          timeout: 300000,
        },
      );
      gestor = data && typeof data === "object" ? data : { ok: true };
    } catch (err) {
      console.error(
        "[entitlement] update-apply al gestor falló:",
        err?.response?.status || err?.message || err,
      );
      throw Object.assign(
        new Error(
          err?.response?.data?.error ||
            err?.message ||
            "No se pudo iniciar el deploy en el gestor",
        ),
        { status: err?.response?.status || 502 },
      );
    }
  }

  return {
    ok: true,
    ticket: ticket.value,
    expiresAt: ticket.expiresAt,
    targetVersion: ticket.targetVersion,
    deployedVersion: SYSTEM_VERSION,
    gestor,
  };
}

/**
 * Confirma actualización al gestor y limpia flags.
 * Acepta ticket válido (aunque no haya JWT) o JWT válido.
 */
export async function acknowledgeUpdateComplete({
  version,
  ticket,
  authenticated = false,
} = {}) {
  const row = await getEntitlementRow();
  const storedTicket = coerceJson(row.updateTicket);
  const ticketOk = ticketIsValid(storedTicket, ticket);

  if (!ticketOk && !authenticated) {
    throw Object.assign(
      new Error("Ticket de actualización inválido o expirado"),
      { status: 401 },
    );
  }

  const deployedVersion = String(SYSTEM_VERSION || "").trim();
  const reported = String(version || deployedVersion || "").trim().slice(0, 40);
  const expected = storedTicket?.targetVersion
    ? String(storedTicket.targetVersion).trim()
    : null;

  if (expected && deployedVersion && expected !== deployedVersion) {
    throw Object.assign(
      new Error(
        `Versión desplegada (${deployedVersion}) no coincide con la esperada (${expected})`,
      ),
      { status: 409 },
    );
  }

  const current = await getEntitlementResponse();
  const forceLogout = Boolean(
    storedTicket?.forceLogout ?? current.update_force_logout,
  );

  // c) Confirmar al gestor ANTES de limpiar local
  if (GESTOR_SYNC_SECRET) {
    const url = `${String(gestorConfig.api).replace(/\/$/, "")}/apps/update-ack`;
    try {
      const { data } = await axios.post(
        url,
        { version: reported || deployedVersion || undefined },
        {
          headers: {
            Authorization: `Bearer ${GESTOR_SYNC_SECRET}`,
            "Content-Type": "application/json",
          },
          timeout: 20000,
        },
      );
      if (data && data.ok === false) {
        throw Object.assign(
          new Error(data.error || "El gestor rechazó la confirmación"),
          { status: 502 },
        );
      }
    } catch (err) {
      if (err.status) throw err;
      console.error(
        "[entitlement] update-ack al gestor falló:",
        err?.response?.status || err?.message || err,
      );
      throw Object.assign(
        new Error(
          err?.response?.data?.error ||
            err?.message ||
            "No se pudo confirmar la actualización al gestor",
        ),
        { status: err?.response?.status || 502 },
      );
    }
  }

  // d) Limpiar estado en una sola operación
  const prev = coerceJson(row.payload) || { ...EMPTY };
  const cleared = {
    ...prev,
    maintenance: Boolean(current.maintenance),
    updating: false,
    update_force: false,
    update_available: false,
    update_force_logout: false,
    update_scheduled_at: null,
    reported_version: reported || deployedVersion || null,
    subscribed: Boolean(current.subscribed),
    features: current.features || [],
    subscription: current.subscription ?? null,
  };

  await row.update({
    payload: cleared,
    source: "update_ack",
    syncedAt: new Date(),
    updateTicket: null,
  });

  // e) Invalidar sesiones si correspondía
  if (forceLogout) {
    await bumpSessionInvalidBefore();
  }

  const saved = await getEntitlementResponse();
  return {
    ok: true,
    logout: forceLogout,
    version: reported || deployedVersion || null,
    subscription: saved,
  };
}

/** @deprecated usar acknowledgeUpdateComplete */
export async function acknowledgeUpdateCompleteLegacy(version) {
  return acknowledgeUpdateComplete({
    version,
    ticket: null,
    authenticated: true,
  });
}

/** Trae del gestor y guarda localmente (bootstrap / refresh manual). */
export async function pullEntitlementFromGestor() {
  if (!GESTOR_SYNC_SECRET) {
    throw Object.assign(
      new Error("GESTOR_SYNC_SECRET no configurado en el backend"),
      { status: 500 },
    );
  }

  const url = `${String(gestorConfig.api).replace(/\/$/, "")}/subscriptions/check`;
  const { data } = await axios.get(url, {
    headers: { Authorization: `Bearer ${GESTOR_SYNC_SECRET}` },
    timeout: 15000,
  });

  return saveEntitlement(data, "gestor_pull");
}

export async function ensureEntitlementTable({ alter = false } = {}) {
  try {
    // alter:true asegura columnas update_ticket / session_invalid_before
    await AppEntitlement.sync({ alter: true });
  } catch (err) {
    console.warn("[entitlement] sync:", err?.message || err);
    await AppEntitlement.sync(alter ? { alter: true } : undefined);
  }
  await AppEntitlement.findOrCreate({
    where: { id: 1 },
    defaults: {
      id: 1,
      payload: { ...EMPTY },
      source: "bootstrap",
      syncedAt: null,
      updateTicket: null,
      sessionInvalidBefore: null,
    },
  });
  await refreshSessionInvalidBeforeCache();
}

/** Gate de feature desde el payload crudo (incluye hidden). */
export async function getFeatureGate(key) {
  const row = await AppEntitlement.findByPk(1);
  const payload = coerceJson(row?.payload) || EMPTY;
  const features = normalizeFeatures(payload.features);
  const f = features.find((x) => x.key === key);
  if (!f) {
    return { present: false, status: "hidden", unlocked: false };
  }
  return {
    present: true,
    status: f.status,
    unlocked: featureIsUnlocked(f.status),
  };
}
