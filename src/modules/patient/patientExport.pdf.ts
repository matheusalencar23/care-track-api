import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import type { BrazilianState } from "../../shared/brazilianStates.js";
import type {
  ConsentGrantor,
  ConsentMethod,
  ConsentType,
} from "../consent/consent.model.js";

const require = createRequire(import.meta.url);

const FONTS = {
  regular: require.resolve("dejavu-fonts-ttf/ttf/DejaVuSans.ttf"),
  bold: require.resolve("dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf"),
};

const TIME_ZONE = "America/Sao_Paulo";
const MARGIN = 50;

export interface ExportProfessional {
  name: string;
  coren: string;
  corenState: BrazilianState;
}

export interface ExportPatient {
  name: string;
  birthDate: string;
  cpf: string | null;
  cns: string | null;
  phone: string | null;
  archivedAt: Date | null;
}

export interface ExportConsent {
  type: ConsentType;
  method: ConsentMethod;
  grantor: ConsentGrantor;
  representativeName: string | null;
  collectedAt: Date;
  needsRenewal: boolean;
}

export interface ExportAttachment {
  fileName: string;
  contentType: string;
  size: number;
  sha256: string;
  archivePath: string | null;
}

export interface ExportRecord {
  createdAt: Date;
  editedAt: Date | null;
  author: ExportProfessional;
  content: string | null;
  attachments: ExportAttachment[];
}

export interface PatientExportData {
  generatedAt: Date;
  generatedBy: ExportProfessional;
  patient: ExportPatient;
  consents: ExportConsent[];
  records: ExportRecord[];
}

const dateTime = new Intl.DateTimeFormat("pt-BR", {
  timeZone: TIME_ZONE,
  dateStyle: "short",
  timeStyle: "short",
});

const formatDateTime = (date: Date) => dateTime.format(date).replace(",", "");

const formatDate = (isoDate: string) => isoDate.split("-").reverse().join("/");

const formatCpf = (cpf: string) =>
  cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");

const formatCoren = (professional: ExportProfessional) =>
  `COREN-${professional.corenState} ${professional.coren}`;

const sizeFormat = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

const formatSize = (bytes: number) => {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${sizeFormat.format(bytes / 1024)} KB`;
  }

  return `${sizeFormat.format(bytes / (1024 * 1024))} MB`;
};

const CONTENT_TYPE_LABELS: Record<string, string> = {
  "image/jpeg": "Imagem JPEG",
  "image/png": "Imagem PNG",
  "image/webp": "Imagem WebP",
  "application/pdf": "PDF",
  "video/mp4": "Vídeo MP4",
  "video/quicktime": "Vídeo MOV",
  "video/webm": "Vídeo WebM",
};

const CONSENT_TYPE_LABELS: Record<ConsentType, string> = {
  image_capture: "Registro e uso de imagem",
};

const CONSENT_METHOD_LABELS: Record<ConsentMethod, string> = {
  written: "por escrito",
  verbal: "verbal",
};

const grantorLabel = (consent: ExportConsent) =>
  consent.grantor === "legal_representative"
    ? `representante legal (${consent.representativeName ?? ""})`
    : "o próprio paciente";

export const buildPatientExportPdf = (data: PatientExportData) => {
  const doc = new PDFDocument({
    size: "A4",
    margin: MARGIN,
    bufferPages: true,
    info: {
      Title: "Histórico do paciente",
      Creator: "Care Track",
      Producer: "Care Track",
    },
  });

  doc.registerFont("regular", FONTS.regular);
  doc.registerFont("bold", FONTS.bold);

  const heading = (text: string) => {
    doc.moveDown(1).font("bold").fontSize(13).text(text).moveDown(0.4);
    doc.font("regular").fontSize(10);
  };

  const field = (label: string, value: string) => {
    doc.font("bold").text(`${label}: `, { continued: true });
    doc.font("regular").text(value);
  };

  doc.font("bold").fontSize(18).text("Histórico do paciente");
  doc
    .font("regular")
    .fontSize(9)
    .fillColor("#444444")
    .text(
      `Gerado em ${formatDateTime(data.generatedAt)} por ${data.generatedBy.name} (${formatCoren(data.generatedBy)}). ` +
        "Contém dados de saúde, que são dados pessoais sensíveis (LGPD): guarde e compartilhe com cuidado. " +
        "Registros anulados e versões anteriores de registros editados não fazem parte desta exportação.",
    )
    .fillColor("black");

  heading("Paciente");
  field("Nome", data.patient.name);
  field("Data de nascimento", formatDate(data.patient.birthDate));
  field(
    "CPF",
    data.patient.cpf ? formatCpf(data.patient.cpf) : "não informado",
  );
  field("CNS", data.patient.cns ?? "não informado");
  field("Telefone", data.patient.phone ?? "não informado");

  if (data.patient.archivedAt) {
    field("Arquivado em", formatDateTime(data.patient.archivedAt));
  }

  heading("Consentimentos ativos");

  if (data.consents.length === 0) {
    doc.text("Nenhum consentimento ativo.");
  }

  for (const consent of data.consents) {
    doc.text(
      `• ${CONSENT_TYPE_LABELS[consent.type]}: dado ${CONSENT_METHOD_LABELS[consent.method]} por ${grantorLabel(consent)} em ${formatDateTime(consent.collectedAt)}.` +
        (consent.needsRenewal
          ? " Precisa ser renovado: o paciente atingiu a maioridade."
          : ""),
    );
  }

  heading("Registros");

  if (data.records.length === 0) {
    doc.text("Nenhum registro ativo.");
  }

  for (const record of data.records) {
    doc
      .moveDown(0.6)
      .font("bold")
      .text(
        `${formatDateTime(record.createdAt)} — ${record.author.name} (${formatCoren(record.author)})`,
      );
    doc.font("regular");

    if (record.editedAt) {
      doc
        .fontSize(8)
        .fillColor("#444444")
        .text(`Editado em ${formatDateTime(record.editedAt)}`)
        .fillColor("black")
        .fontSize(10);
    }

    if (record.content !== null) {
      doc.text(record.content);
    }

    for (const attachment of record.attachments) {
      const type =
        CONTENT_TYPE_LABELS[attachment.contentType] ?? attachment.contentType;
      const location = attachment.archivePath
        ? `arquivo ${attachment.archivePath}`
        : "não incluído: fotos e vídeos exigem um consentimento de uso de imagem ativo";

      doc.text(
        `Anexo: ${attachment.fileName} (${type}, ${formatSize(attachment.size)}) — ${location}`,
      );
      doc
        .fontSize(7)
        .fillColor("#666666")
        .text(`SHA-256 ${attachment.sha256}`)
        .fillColor("black")
        .fontSize(10);
    }
  }

  const pages = doc.bufferedPageRange();

  for (let index = 0; index < pages.count; index += 1) {
    doc.switchToPage(pages.start + index);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .font("regular")
      .fontSize(8)
      .fillColor("#666666")
      .text(
        `Página ${index + 1} de ${pages.count}`,
        MARGIN,
        doc.page.height - MARGIN / 2 - 8,
        { width: doc.page.width - MARGIN * 2, align: "center" },
      );
    doc.page.margins.bottom = bottom;
  }

  doc.end();

  return doc;
};
