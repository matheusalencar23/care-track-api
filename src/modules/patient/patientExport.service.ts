import type { Readable } from "node:stream";
import { ZipFile } from "yazl";
import * as patientRepository from "./patient.repository.js";
import * as consentRepository from "../consent/consent.repository.js";
import * as recordRepository from "../record/record.repository.js";
import * as attachmentService from "../attachment/attachment.service.js";
import * as attachmentFile from "../attachment/attachment.file.js";
import * as auditLogService from "../audit/auditLog.service.js";
import * as storageService from "../../services/storage/storage.service.js";
import { needsRenewal } from "../consent/consent.service.js";
import { NotFoundException } from "../../shared/exceptions/index.js";
import { withOwnerScope } from "../../db/db.js";
import {
  buildPatientExportPdf,
  type ExportProfessional,
  type ExportRecord,
} from "./patientExport.pdf.js";

export const EXPORT_PDF_NAME = "historico.pdf";

const ATTACHMENTS_DIR = "anexos";
const FILE_NAME_MAX_LENGTH = 100;

interface Exporter extends ExportProfessional {
  id: string;
}

const archiveFileName = (fileName: string) =>
  fileName
    .replace(/[\p{Cc}/\\:*?"<>|]/gu, "_")
    .replace(/^\.+/, "_")
    .slice(0, FILE_NAME_MAX_LENGTH);

const exportDate = (date: Date) => date.toISOString().slice(0, 10);

export const exportPatient = async (exporter: Exporter, patientId: string) => {
  const ownerId = exporter.id;

  const loaded = await withOwnerScope(ownerId, async () => {
    const patient = await patientRepository.findByIdForOwner(
      patientId,
      ownerId,
    );

    if (!patient) {
      throw new NotFoundException("PATIENT_NOT_FOUND");
    }

    const consents = (
      await consentRepository.listForPatient(ownerId, patientId)
    ).filter((consent) => consent.status === "active");
    const records = await recordRepository.listActiveWithCurrentVersion(
      ownerId,
      patientId,
    );
    const attachments = await attachmentService.listForRecords(
      ownerId,
      records.map(({ record }) => record.id),
    );

    await auditLogService.record({
      userId: ownerId,
      action: "patient.export",
      resourceType: "patient",
      resourceId: patientId,
      patientId,
    });

    return { patient, consents, records, attachments };
  });

  const { patient } = loaded;
  const hasImageConsent = loaded.consents.some(
    (consent) =>
      consent.type === "image_capture" &&
      !needsRenewal(consent, patient.birthDate),
  );
  const files: { archivePath: string; storageKey: string }[] = [];

  const records: ExportRecord[] = loaded.records.map(({ record, version }) => ({
    createdAt: record.createdAt,
    editedAt: version.version > 1 ? version.createdAt : null,
    author: {
      name: version.authorName,
      coren: version.authorCoren,
      corenState: version.authorCorenState,
    },
    content: version.content,
    attachments: (loaded.attachments.get(record.id) ?? []).map((attachment) => {
      const needsImageConsent =
        attachmentFile.isImage(attachment.contentType) ||
        attachmentFile.isVideo(attachment.contentType);
      const archivePath =
        needsImageConsent && !hasImageConsent
          ? null
          : `${ATTACHMENTS_DIR}/${attachment.id}-${archiveFileName(attachment.fileName)}`;

      if (archivePath) {
        files.push({ archivePath, storageKey: attachment.storageKey });
      }

      return {
        fileName: attachment.fileName,
        contentType: attachment.contentType,
        size: attachment.size,
        sha256: attachment.sha256,
        archivePath,
      };
    }),
  }));

  const generatedAt = new Date();
  const pdf = buildPatientExportPdf({
    generatedAt,
    generatedBy: {
      name: exporter.name,
      coren: exporter.coren,
      corenState: exporter.corenState,
    },
    patient: {
      name: patient.name,
      birthDate: patient.birthDate,
      cpf: patient.cpf,
      cns: patient.cns,
      phone: patient.phone,
      archivedAt: patient.archivedAt,
    },
    consents: loaded.consents.map((consent) => ({
      type: consent.type,
      method: consent.method,
      grantor: consent.grantor,
      representativeName: consent.representativeName,
      collectedAt: consent.collectedAt,
      needsRenewal: needsRenewal(consent, patient.birthDate),
    })),
    records,
  });

  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  zip.on("error", (err: Error) => output.destroy(err));

  zip.addReadStream(pdf, EXPORT_PDF_NAME, { mtime: generatedAt });

  for (const file of files) {
    zip.addReadStreamLazy(
      file.archivePath,
      { compress: false, mtime: generatedAt },
      (callback) => {
        storageService.getObjectStream(file.storageKey).then(
          (stream) => {
            callback(null, stream);
          },
          (err: unknown) => {
            output.destroy(err as Error);
          },
        );
      },
    );
  }

  zip.end();

  return {
    fileName: `historico-paciente-${patientId}-${exportDate(generatedAt)}.zip`,
    stream: output,
  };
};
