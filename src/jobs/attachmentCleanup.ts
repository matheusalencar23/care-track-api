import { ZodError } from "zod";
import {
  cleanupAttachments,
  cutoffFor,
  parseAttachmentCleanupArgs,
} from "../modules/attachment/attachmentCleanup.js";
import { AppLogger } from "../shared/appLogger.js";
import { errorDetails } from "../shared/errorDetails.js";

const REQUIRED_VARIABLES = [
  "CLEANUP_DATABASE_URL",
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;

const missing = REQUIRED_VARIABLES.filter((name) => !process.env[name]);

if (missing.length > 0) {
  AppLogger.error("Missing required environment variables", {
    variables: missing,
  });
  process.exit(1);
}

const env = (name: (typeof REQUIRED_VARIABLES)[number]) =>
  process.env[name] as string;

try {
  const { olderThanHours, apply } = parseAttachmentCleanupArgs(
    process.argv.slice(2),
  );
  const olderThan = cutoffFor(olderThanHours);
  const result = await cleanupAttachments(
    env("CLEANUP_DATABASE_URL"),
    {
      endpoint: env("S3_ENDPOINT"),
      region: env("S3_REGION"),
      bucket: env("S3_BUCKET"),
      accessKeyId: env("S3_ACCESS_KEY_ID"),
      secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
      forcePathStyle: process.env["S3_FORCE_PATH_STYLE"] === "true",
    },
    { olderThan, apply },
  );

  AppLogger.info("Attachment cleanup finished", {
    apply,
    olderThan: olderThan.toISOString(),
    ...result,
  });

  if (result.failedObjects > 0) {
    process.exitCode = 1;
  }
} catch (err) {
  const code = (err as { code?: unknown }).code;

  if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) {
    AppLogger.error("Invalid attachment cleanup options", {
      issues: [(err as Error).message],
    });
  } else if (err instanceof ZodError) {
    AppLogger.error("Invalid attachment cleanup options", {
      issues: err.issues.map((issue) => issue.message),
    });
  } else {
    AppLogger.error("Attachment cleanup failed", errorDetails(err));
  }

  process.exitCode = 1;
}
