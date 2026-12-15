/**
 * Invalida sesiones JWT emitidas antes de un corte (p. ej. update_force_logout).
 * Cache en memoria + columna app_entitlements.session_invalid_before.
 */
import { AppEntitlement } from "../models/AppEntitlement.js";

let cacheEpoch = 0;
let loaded = false;

export function getSessionInvalidBefore() {
  return cacheEpoch;
}

export async function refreshSessionInvalidBeforeCache() {
  try {
    const row = await AppEntitlement.findByPk(1, {
      attributes: ["sessionInvalidBefore"],
    });
    cacheEpoch = Number(row?.sessionInvalidBefore) || 0;
    loaded = true;
  } catch {
    cacheEpoch = 0;
    loaded = true;
  }
  return cacheEpoch;
}

export async function ensureSessionInvalidBeforeLoaded() {
  if (!loaded) await refreshSessionInvalidBeforeCache();
  return cacheEpoch;
}

/** Marca inválidos todos los JWT emitidos hasta ahora (iat < now). */
export async function bumpSessionInvalidBefore() {
  const now = Math.floor(Date.now() / 1000);
  const [row] = await AppEntitlement.findOrCreate({
    where: { id: 1 },
    defaults: {
      id: 1,
      payload: {},
      source: "session_invalidation",
      syncedAt: null,
      sessionInvalidBefore: now,
    },
  });
  const next = Math.max(Number(row.sessionInvalidBefore) || 0, now);
  await row.update({ sessionInvalidBefore: next });
  cacheEpoch = next;
  loaded = true;
  return next;
}
