import {
  getEntitlementResponse,
  saveEntitlement,
  pullEntitlementFromGestor,
  acknowledgeUpdateComplete,
  requestUpdateApply,
} from "../services/entitlementService.js";
import { getHeaderToken, verifyJWT } from "../libs/jwt.js";
import { notifyOk, notifyFail } from "../services/notifyRaptorSolutions.js";
import { broadcastEntitlementUpdated } from "../sockets/notificationSocket.js";

/** GET — lo que usa el frontend (sin llamar al gestor). */
export async function getSubscription(req, res, next) {
  try {
    const data = await getEntitlementResponse();
    res.json(data);
  } catch (err) {
    next(err);
  }
}

/**
 * PUT — el gestor empuja la habilitación aquí.
 * Header: Authorization: Bearer <GESTOR_SYNC_SECRET>
 * Body: mismo shape que /api/subscriptions/check del gestor.
 */
export async function putEntitlementFromGestor(req, res, next) {
  try {
    const data = await saveEntitlement(req.body, "gestor_push");
    broadcastEntitlementUpdated(data);
    notifyOk("subscription.entitlement_updated", "Entitlement actualizado", data);
    res.json({ ok: true, ...data });
  } catch (err) {
    notifyFail("subscription.entitlement_update_failed", "Error al actualizar entitlement", {
      error: err,
      req,
      httpStatus: err.status || 500,
    });
    next(err);
  }
}

/**
 * POST — Frontend: usuario aceptó «Actualizar ahora» → ticket + deploy diferido.
 * Requiere JWT válido. No invalida sesiones.
 * Body opcional: { targetVersion?: string }
 */
export async function postUpdateApply(req, res, next) {
  try {
    const targetVersion = req.body?.targetVersion || req.body?.version || null;
    const data = await requestUpdateApply({ targetVersion });
    const sub = await getEntitlementResponse();
    broadcastEntitlementUpdated(sub);
    notifyOk("subscription.update_apply", "Deploy de actualización solicitado", {
      ticket: Boolean(data.ticket),
    });
    res.json({ ok: true, ...data });
  } catch (err) {
    notifyFail("subscription.update_apply_failed", "Error al solicitar deploy", {
      error: err,
      req,
      httpStatus: err.status || 500,
    });
    next(err);
  }
}

/**
 * POST — Frontend: barra al 100% → confirma al gestor y limpia flags.
 * Body: { version?: string, ticket?: string }
 * Acepta ticket válido aunque no haya Authorization.
 */
export async function postUpdateComplete(req, res, next) {
  try {
    const version = req.body?.version;
    const ticket = req.body?.ticket;

    let authenticated = false;
    const raw = getHeaderToken(req);
    if (raw) {
      try {
        await verifyJWT(raw);
        authenticated = true;
      } catch {
        authenticated = false;
      }
    }

    const data = await acknowledgeUpdateComplete({
      version,
      ticket,
      authenticated,
    });
    if (data?.subscription) {
      broadcastEntitlementUpdated(data.subscription);
    } else {
      broadcastEntitlementUpdated(await getEntitlementResponse());
    }
    notifyOk("subscription.update_ack", "Actualización confirmada", {
      version: data.version || null,
      logout: Boolean(data.logout),
    });
    res.json({
      ok: true,
      logout: Boolean(data.logout),
      version: data.version || null,
    });
  } catch (err) {
    notifyFail("subscription.update_ack_failed", "Error al confirmar actualización", {
      error: err,
      req,
      httpStatus: err.status || 500,
    });
    if (err.status) {
      return res.status(err.status).json({
        ok: false,
        message: err.message || "Error al confirmar actualización",
      });
    }
    next(err);
  }
}

/** POST — Propietario: forzar pull desde el gestor (diagnóstico / bootstrap). */
export async function pullSubscription(req, res, next) {
  try {
    const data = await pullEntitlementFromGestor();
    broadcastEntitlementUpdated(data);
    notifyOk("subscription.pulled", "Suscripción sincronizada", data);
    res.json({ ok: true, ...data });
  } catch (err) {
    const status = err.response?.status || err.status || 500;
    const message =
      err.response?.data?.error ||
      err.message ||
      "Error al sincronizar con el gestor";
    notifyFail("subscription.pull_failed", message, {
      error: err,
      req,
      httpStatus: status,
    });
    res.status(status).json({ error: message });
  }
}
