import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { ExifTool } from "exiftool-vendored";
import { fileTypeFromFile } from "file-type";
import { ATTACHMENT_CONTENT_TYPES } from "./attachment.model.js";

const exiftool = new ExifTool({ maxProcs: 2 });

export class PdfPasswordProtectedError extends Error {
  constructor() {
    super("The PDF requires a password to open");
  }
}

export class PdfPasswordInvalidError extends Error {
  constructor() {
    super("The PDF password is invalid");
  }
}

const execFileAsync = promisify(execFile);

const QPDF_TIMEOUT_MS = 60_000;
const QPDF_MEMORY_KB = 1024 * 1024;

const ZERO_DATE = "0000:00:00 00:00:00";

const REMOVE_VIDEO_METADATA_ARGS = [
  "-all=",
  ...[
    "QuickTime:CreateDate",
    "QuickTime:ModifyDate",
    "TrackCreateDate",
    "TrackModifyDate",
    "MediaCreateDate",
    "MediaModifyDate",
  ].map((tag) => `-${tag}=${ZERO_DATE}`),
  "-overwrite_original",
];

const PDF_PERSONAL_TAGS = [
  "Author",
  "Title",
  "Subject",
  "Keywords",
  "Creator",
  "CreatorTool",
  "Producer",
  "CreateDate",
  "ModifyDate",
];

const REMOVE_METADATA_ARGS = [
  "-all=",
  "-tagsFromFile",
  "@",
  "-Orientation",
  "-ICC_Profile",
  "-overwrite_original",
];

export const detectContentType = async (filePath: string) => {
  const mime = (await fileTypeFromFile(filePath))?.mime as string | undefined;

  return (ATTACHMENT_CONTENT_TYPES as readonly (string | undefined)[]).includes(
    mime,
  )
    ? (mime as string)
    : null;
};

export const isImage = (contentType: string) =>
  contentType.startsWith("image/");

export const isVideo = (contentType: string) =>
  contentType.startsWith("video/");

export const isPdf = (contentType: string) => contentType === "application/pdf";

const hasLocation = (tags: object) =>
  Object.keys(tags).some((tag) => /^GPS|Location/i.test(tag));

const qpdf = async (args: string[], input = "") => {
  const execution = execFileAsync(
    "sh",
    ["-c", 'ulimit -v "$0" && exec qpdf "$@"', String(QPDF_MEMORY_KB), ...args],
    { timeout: QPDF_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
  );
  execution.child.stdin?.on("error", () => {});
  execution.child.stdin?.end(input);
  await execution;
};

const exitCode = (err: unknown) => (err as { code?: unknown }).code;

const isInvalidPassword = (err: unknown) =>
  exitCode(err) === 2 &&
  String((err as { stderr?: unknown }).stderr ?? "").includes(
    "invalid password",
  );

const requiresPassword = async (filePath: string) => {
  try {
    await qpdf(["--requires-password", filePath]);
    return true;
  } catch (err) {
    if (exitCode(err) === 2 || exitCode(err) === 3) {
      return false;
    }

    throw err;
  }
};

export const removeImageMetadata = async (filePath: string) => {
  await exiftool.write(
    filePath,
    {},
    { writeArgs: REMOVE_METADATA_ARGS, ignoreMinorErrors: true },
  );

  const tags = await exiftool.read(filePath);

  if (Object.keys(tags).some((tag) => tag.startsWith("GPS"))) {
    throw new Error("The image metadata could not be removed");
  }
};

export const removeVideoMetadata = async (
  filePath: string,
  contentType: string,
) => {
  if (contentType !== "video/webm") {
    await exiftool.write(
      filePath,
      {},
      { writeArgs: REMOVE_VIDEO_METADATA_ARGS, ignoreMinorErrors: true },
    );
  }

  const tags = await exiftool.read(filePath, { readArgs: ["-ee"] });

  if (hasLocation(tags)) {
    throw new Error("The video location could not be removed");
  }
};

const rewritePdf = async (
  filePath: string,
  extraArgs: string[] = [],
  input?: string,
) => {
  const rewrittenPath = filePath.replace(/\.pdf$/, ".rewritten.pdf");

  try {
    try {
      await qpdf([...extraArgs, filePath, rewrittenPath], input);
    } catch (err) {
      if (exitCode(err) !== 3) {
        throw err;
      }
    }

    await rename(rewrittenPath, filePath);
  } finally {
    await rm(rewrittenPath, { force: true });
  }
};

const decryptWithPassword = async (filePath: string, password: string) => {
  try {
    await rewritePdf(filePath, ["--decrypt", "--password-file=-"], password);
  } catch (err) {
    if (isInvalidPassword(err)) {
      throw new PdfPasswordInvalidError();
    }

    throw err;
  }
};

const cleanPdf = async (filePath: string, password?: string) => {
  if (await requiresPassword(filePath)) {
    if (password === undefined) {
      throw new PdfPasswordProtectedError();
    }

    await decryptWithPassword(filePath, password);
  }

  await rewritePdf(filePath, ["--decrypt"]);
  await exiftool.write(
    filePath,
    {},
    { writeArgs: ["-all=", "-overwrite_original"], ignoreMinorErrors: true },
  );
  await rewritePdf(filePath);

  const tags = await exiftool.read(filePath);

  if (PDF_PERSONAL_TAGS.some((tag) => tag in tags)) {
    throw new Error("The PDF metadata could not be removed");
  }
};

export const removePdfMetadata = async (
  uploadPath: string,
  password?: string,
) => {
  const filePath = `${uploadPath}.pdf`;

  await rename(uploadPath, filePath);

  try {
    await cleanPdf(filePath, password);
  } finally {
    await rename(filePath, uploadPath);
  }
};

export const removeMetadata = async (
  filePath: string,
  contentType: string,
  pdfPassword?: string,
) => {
  if (isImage(contentType)) {
    await removeImageMetadata(filePath);
  } else if (isVideo(contentType)) {
    await removeVideoMetadata(filePath, contentType);
  } else if (isPdf(contentType)) {
    await removePdfMetadata(filePath, pdfPassword);
  }
};

export const describeFile = async (filePath: string) => {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);

  return {
    size: (await stat(filePath)).size,
    sha256: hash.digest("hex"),
  };
};

export const closeFileProcessing = async () => {
  await exiftool.end();
};
