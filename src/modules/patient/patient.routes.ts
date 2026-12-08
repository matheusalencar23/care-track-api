import { Router } from "express";

import * as patientController from "./patient.controller.js";
import {
  ArchivePatientSchema,
  CreatePatientSchema,
  GetPatientSchema,
  ListPatientsSchema,
  UpdatePatientSchema,
} from "./patient.schema.js";
import { schemaValidationMiddleware } from "../../middlewares/schemaValidation.middleware.js";
import { authenticationMiddleware } from "../auth/auth.middleware.js";
import { userLimiter } from "../../middlewares/rateLimit.middleware.js";
import consentRoutes from "../consent/consent.routes.js";
import recordRoutes from "../record/record.routes.js";
import attachmentRoutes from "../attachment/attachment.routes.js";

const routes = Router();

routes.use(authenticationMiddleware);
routes.use(userLimiter);

routes.post(
  "/",
  schemaValidationMiddleware(CreatePatientSchema),
  patientController.create,
);

routes.get(
  "/",
  schemaValidationMiddleware(ListPatientsSchema),
  patientController.list,
);

routes.get(
  "/:id",
  schemaValidationMiddleware(GetPatientSchema),
  patientController.get,
);

routes.put(
  "/:id",
  schemaValidationMiddleware(UpdatePatientSchema),
  patientController.update,
);

routes.post(
  "/:id/archive",
  schemaValidationMiddleware(ArchivePatientSchema),
  patientController.archive,
);

routes.post(
  "/:id/unarchive",
  schemaValidationMiddleware(ArchivePatientSchema),
  patientController.unarchive,
);

routes.get(
  "/:id/export",
  schemaValidationMiddleware(GetPatientSchema),
  patientController.exportPatient,
);

routes.use("/:id/consents", consentRoutes);

routes.use("/:id/records", recordRoutes);

routes.use("/:id/attachments", attachmentRoutes);

export default routes;
