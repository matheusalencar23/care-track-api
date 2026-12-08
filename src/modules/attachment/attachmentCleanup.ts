import { parseArgs } from "node:util";
import {
  DeleteObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { and, asc, gt, inArray, isNull, lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import z from "zod";
import { AppLogger } from "../../shared/appLogger.js";
import { errorDetails } from "../../shared/errorDetails.js";
import { ATTACHMENT_KEY_PREFIX, attachments } from "./attachment.model.js";

const BATCH_SIZE = 100;
const HOUR_MS = 60 * 60 * 1000;

const attachmentCleanupOptionsSchema = z.object({
  olderThanHours: z.coerce
    .number("--older-than-hours deve ser um número inteiro de horas")
    .int("--older-than-hours deve ser um número inteiro de horas")
    .min(1, "--older-than-hours deve ser de pelo menos 1 hora")
    .default(24),
  apply: z.boolean().default(false),
});

export type AttachmentCleanupArgs = z.infer<
  typeof attachmentCleanupOptionsSchema
>;

export const parseAttachmentCleanupArgs = (args: string[]) => {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      "older-than-hours": { type: "string" },
      apply: { type: "boolean" },
    },
  });

  return attachmentCleanupOptionsSchema.parse({
    olderThanHours: values["older-than-hours"],
    apply: values.apply,
  });
};

export const cutoffFor = (olderThanHours: number, now = new Date()) =>
  new Date(now.getTime() - olderThanHours * HOUR_MS);

export interface CleanupStorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface AttachmentCleanupOptions {
  olderThan: Date;
  apply: boolean;
}

export const cleanupAttachments = async (
  connectionString: string,
  storage: CleanupStorageConfig,
  options: AttachmentCleanupOptions,
) => {
  const pool = new pg.Pool({ connectionString, max: 1 });
  const db = drizzle(pool, { casing: "snake_case" });
  const client = new S3Client({
    endpoint: storage.endpoint,
    region: storage.region,
    forcePathStyle: storage.forcePathStyle,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: storage.accessKeyId,
      secretAccessKey: storage.secretAccessKey,
    },
  });
  const result = {
    abandonedAttachments: 0,
    orphanObjects: 0,
    failedObjects: 0,
  };
  const attempted = new Set<string>();

  const removeObject = async (key: string) => {
    attempted.add(key);

    if (!options.apply) {
      return true;
    }

    try {
      await client.send(
        new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
      );
      return true;
    } catch (err) {
      result.failedObjects += 1;
      AppLogger.error("Storage object removal failed", {
        storageKey: key,
        ...errorDetails(err),
      });
      return false;
    }
  };

  const abandoned = (after?: string) =>
    and(
      isNull(attachments.recordId),
      lt(attachments.createdAt, options.olderThan),
      after ? gt(attachments.id, after) : undefined,
    );

  const nextAbandonedBatch = async (after?: string) => {
    if (!options.apply) {
      return await db
        .select({ id: attachments.id, storageKey: attachments.storageKey })
        .from(attachments)
        .where(abandoned(after))
        .orderBy(asc(attachments.id))
        .limit(BATCH_SIZE);
    }

    return await db
      .delete(attachments)
      .where(
        and(
          isNull(attachments.recordId),
          inArray(
            attachments.id,
            db
              .select({ id: attachments.id })
              .from(attachments)
              .where(abandoned())
              .orderBy(asc(attachments.id))
              .limit(BATCH_SIZE),
          ),
        ),
      )
      .returning({ id: attachments.id, storageKey: attachments.storageKey });
  };

  try {
    let after: string | undefined;

    for (;;) {
      const rows = await nextAbandonedBatch(after);

      for (const row of rows) {
        result.abandonedAttachments += 1;

        if (await removeObject(row.storageKey)) {
          AppLogger.info(
            options.apply
              ? "Abandoned attachment removed"
              : "Abandoned attachment found",
            { attachmentId: row.id, storageKey: row.storageKey },
          );
        }
      }

      const last = rows.at(-1);

      if (rows.length < BATCH_SIZE || !last) {
        break;
      }

      after = last.id;
    }

    let continuationToken: string | undefined;

    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: storage.bucket,
          Prefix: ATTACHMENT_KEY_PREFIX,
          ContinuationToken: continuationToken,
        }),
      );
      const candidates = (page.Contents ?? []).flatMap((object) =>
        object.Key &&
        object.LastModified &&
        object.LastModified < options.olderThan &&
        !attempted.has(object.Key)
          ? [object.Key]
          : [],
      );

      if (candidates.length > 0) {
        const inUse = await pool.query<{ storage_key: string }>(
          "SELECT attachment_storage_keys_in_use($1::text[]) AS storage_key",
          [candidates],
        );
        const keysInUse = new Set(inUse.rows.map((row) => row.storage_key));

        for (const key of candidates) {
          if (keysInUse.has(key)) {
            continue;
          }

          result.orphanObjects += 1;

          if (await removeObject(key)) {
            AppLogger.info(
              options.apply
                ? "Orphan storage object removed"
                : "Orphan storage object found",
              { storageKey: key },
            );
          }
        }
      }

      continuationToken = page.IsTruncated
        ? page.NextContinuationToken
        : undefined;
    } while (continuationToken);
  } finally {
    client.destroy();
    await pool.end();
  }

  return result;
};
