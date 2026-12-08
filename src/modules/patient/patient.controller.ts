import { pipeline } from "node:stream/promises";
import { NextFunction, Request, Response } from "express";
import { AppLogger } from "../../shared/appLogger.js";
import { errorDetails } from "../../shared/errorDetails.js";
import * as patientService from "./patient.service.js";
import * as patientExportService from "./patientExport.service.js";
import { ListPatientsQuerySchema } from "./patient.schema.js";
import { UnauthorizedException } from "../../shared/exceptions/index.js";

const patientFields = (body: Request["body"]) => {
  const { name, birthDate, cpf, cns, phone } = body;
  return { name, birthDate, cpf, cns, phone };
};

export const create = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  AppLogger.info("Creating patient...");

  try {
    if (!req.user) {
      throw new UnauthorizedException("UNAUTHORIZED");
    }

    const patient = await patientService.createPatient(
      req.user.id,
      patientFields(req.body),
    );

    return res.status(201).json(patient);
  } catch (err) {
    AppLogger.error("Error creating patient");
    return next(err);
  }
};

export const list = async (req: Request, res: Response, next: NextFunction) => {
  AppLogger.info("Listing patients...");

  try {
    if (!req.user) {
      throw new UnauthorizedException("UNAUTHORIZED");
    }

    const result = await patientService.listPatients(
      req.user.id,
      ListPatientsQuerySchema.parse(req.query),
    );

    return res.json(result);
  } catch (err) {
    AppLogger.error("Error listing patients");
    return next(err);
  }
};

export const get = async (req: Request, res: Response, next: NextFunction) => {
  AppLogger.info("Getting patient...");

  try {
    if (!req.user) {
      throw new UnauthorizedException("UNAUTHORIZED");
    }

    const patient = await patientService.getPatient(
      req.user.id,
      req.params["id"] as string,
    );

    return res.json(patient);
  } catch (err) {
    AppLogger.error("Error getting patient");
    return next(err);
  }
};

export const update = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  AppLogger.info("Updating patient...");

  try {
    if (!req.user) {
      throw new UnauthorizedException("UNAUTHORIZED");
    }

    const patient = await patientService.updatePatient(
      req.user.id,
      req.params["id"] as string,
      patientFields(req.body),
    );

    return res.json(patient);
  } catch (err) {
    AppLogger.error("Error updating patient");
    return next(err);
  }
};

export const archive = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  AppLogger.info("Archiving patient...");

  try {
    if (!req.user) {
      throw new UnauthorizedException("UNAUTHORIZED");
    }

    const patient = await patientService.archivePatient(
      req.user.id,
      req.params["id"] as string,
    );

    return res.json(patient);
  } catch (err) {
    AppLogger.error("Error archiving patient");
    return next(err);
  }
};

export const unarchive = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  AppLogger.info("Unarchiving patient...");

  try {
    if (!req.user) {
      throw new UnauthorizedException("UNAUTHORIZED");
    }

    const patient = await patientService.unarchivePatient(
      req.user.id,
      req.params["id"] as string,
    );

    return res.json(patient);
  } catch (err) {
    AppLogger.error("Error unarchiving patient");
    return next(err);
  }
};

export const exportPatient = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  AppLogger.info("Exporting patient...");
  let streaming = false;

  try {
    if (!req.user) {
      throw new UnauthorizedException("UNAUTHORIZED");
    }

    const { fileName, stream } = await patientExportService.exportPatient(
      req.user,
      req.params["id"] as string,
    );

    res.status(200).type("application/zip").attachment(fileName);
    streaming = true;
    await pipeline(stream, res);
  } catch (err) {
    if (streaming) {
      AppLogger.error("Error streaming patient export", errorDetails(err));
      res.destroy();
      return;
    }

    AppLogger.error("Error exporting patient");
    return next(err);
  }
};
