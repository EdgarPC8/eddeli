import { Router } from "express";
import {
  getSubscription,
  putEntitlementFromGestor,
  pullSubscription,
  postUpdateComplete,
  postUpdateApply,
} from "../controllers/SubscriptionController.js";
import { requireGestorSyncSecret } from "../middlewares/gestorSyncMiddleware.js";
import {
  isAuthenticated,
  requireAdminOrProgrammer,
} from "../middlewares/authMiddelware.js";

const router = Router();

/** Frontend: suscripción local. */
router.get("/subscription", getSubscription);

/** Frontend: aceptó actualizar → ticket + deploy diferido en gestor. */
router.post(
  "/subscription/update-apply",
  isAuthenticated,
  postUpdateApply,
);

/**
 * Frontend: terminó la UI de update → limpia flags y avisa al gestor.
 * Auth opcional: acepta ticket one-shot (sin JWT) para no fallar tras force logout.
 */
router.post("/subscription/update-complete", postUpdateComplete);

/** Gestor → habilita / actualiza entitlement en esta app. */
router.put(
  "/subscription/entitlement",
  requireGestorSyncSecret,
  putEntitlementFromGestor,
);

/** Bootstrap manual desde el gestor (solo admin/programador). */
router.post(
  "/subscription/pull",
  isAuthenticated,
  requireAdminOrProgrammer,
  pullSubscription,
);

export default router;
