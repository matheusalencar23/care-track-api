import z from "zod";
import {
  ApiOperation,
  component,
  errorResponse,
  validationErrorResponse,
} from "../../docs/apiDocs.js";
import { ATTACHMENT_CONTENT_TYPES } from "./attachment.model.js";
import {
  CreateAttachmentSchema,
  DownloadAttachmentSchema,
  ListAttachmentsSchema,
  PatientParamsSchema,
} from "./attachment.schema.js";

const attachmentFields = z.object({
  id: z.uuid(),
  patientId: z.uuid(),
  recordId: z
    .uuid()
    .nullable()
    .meta({ description: "Nulo enquanto o anexo não entrou em um registro" }),
  fileName: z.string(),
  contentType: z.enum(ATTACHMENT_CONTENT_TYPES),
  size: z.int().meta({ description: "Tamanho em bytes do arquivo gravado" }),
  sha256: z.string().meta({ description: "Hash do arquivo gravado" }),
  createdAt: z.iso.datetime(),
});

export const AttachmentSchema = component("Attachment", attachmentFields);

const AttachmentPageSchema = component(
  "AttachmentPage",
  z.object({
    items: z.array(AttachmentSchema),
    nextCursor: z.uuid().nullable().meta({
      description: "Valor do `cursor` da próxima página; nulo no fim",
    }),
  }),
);

const AttachmentDownloadSchema = component(
  "AttachmentDownload",
  attachmentFields.extend({
    downloadUrl: z.url().meta({ description: "URL assinada de curta duração" }),
    downloadUrlExpiresAt: z.iso.datetime(),
  }),
);

const notFound = errorResponse("Paciente ou anexo não encontrado.");

const UploadAttachmentSchema = z.object({
  params: PatientParamsSchema.shape.params,
  body: z.object({
    file: z.string().meta({
      format: "binary",
      description:
        "Arquivo. O tipo é detectado pelo conteúdo, e os metadados são removidos antes de gravar: de imagens e vídeos (como GPS, aparelho e data da gravação) e de PDFs (autor, título, XMP). PDFs que pedem senha para abrir só são aceitos com a `password`, e são gravados sem a senha.",
    }),
    password: CreateAttachmentSchema.shape.body.shape.password.meta({
      description:
        "Senha de abertura do PDF, só quando a resposta anterior foi `ATTACHMENT_PDF_PASSWORD_PROTECTED`. Usada apenas para remover a proteção: não é gravada nem registrada em log. Ignorada para outros arquivos e para PDFs sem senha.",
    }),
  }),
});

export const attachmentOperations: ApiOperation[] = [
  {
    method: "post",
    path: "/patients/:id/attachments",
    tag: "Anexos",
    summary: "Envia um anexo",
    description:
      "Grava o arquivo, ainda sem registro. Depois, informe o id em `attachmentIds` ao criar o registro. Fotos e vídeos (pelo tipo detectado) exigem um consentimento `image_capture` ativo e sem `needsRenewal`; PDFs não.",
    authenticated: true,
    request: UploadAttachmentSchema,
    multipart: true,
    responses: {
      201: { description: "Anexo gravado.", schema: AttachmentSchema },
      404: errorResponse("Paciente não encontrado."),
      409: errorResponse(
        "Paciente arquivado, ou foto ou vídeo sem consentimento de uso de imagem ativo (`ATTACHMENT_CONSENT_REQUIRED`).",
      ),
      413: errorResponse("Arquivo acima do tamanho máximo."),
      422: validationErrorResponse(
        "Arquivo ausente, nome inválido, tipo não permitido, arquivo corrompido ou cujos metadados não puderam ser removidos (`ATTACHMENT_CONTENT_INVALID`), PDF que pede senha para abrir enviado sem a `password` (`ATTACHMENT_PDF_PASSWORD_PROTECTED`) ou com a senha errada (`ATTACHMENT_PDF_PASSWORD_INVALID`).",
      ),
    },
  },
  {
    method: "get",
    path: "/patients/:id/attachments",
    tag: "Anexos",
    summary: "Lista os anexos do paciente",
    description:
      "Só os anexos já ligados a registros, do mais novo para o mais antigo (pelo horário do envio), com paginação por cursor: envie o `nextCursor` da resposta como `cursor` para buscar a próxima página. Como na linha do tempo, os anexos de registros anulados só aparecem com `status=voided`. Devolve só os metadados, sem URL: para abrir o arquivo, use a rota de download. A consulta é registrada na auditoria.",
    authenticated: true,
    request: ListAttachmentsSchema,
    responses: {
      200: { description: "Página de anexos.", schema: AttachmentPageSchema },
      404: errorResponse("Paciente não encontrado."),
    },
  },
  {
    method: "get",
    path: "/patients/:id/attachments/:attachmentId/download",
    tag: "Anexos",
    summary: "Gera a URL de download de um anexo",
    description:
      "A URL é assinada e de curta duração. Cada chamada é registrada na auditoria. Fotos e vídeos só são liberados com um consentimento `image_capture` ativo e sem `needsRenewal`; PDFs não dependem dele. Por padrão, a URL força o download (`Content-Disposition: attachment`); com `disposition=inline`, o navegador exibe o arquivo, para a pré-visualização de PDFs no front. O arquivo sempre volta com `Cache-Control: no-store`, para o navegador não gravá-lo no cache em disco.",
    authenticated: true,
    request: DownloadAttachmentSchema,
    responses: {
      200: {
        description: "URL de download.",
        schema: AttachmentDownloadSchema,
      },
      404: notFound,
      409: errorResponse(
        "Foto ou vídeo sem consentimento de uso de imagem ativo (`ATTACHMENT_CONSENT_REQUIRED`).",
      ),
      422: validationErrorResponse("ID inválido ou `disposition` inválida."),
    },
  },
];
