import { randomUUID } from "node:crypto";
import {
  CreateBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { eq } from "drizzle-orm";
import pg from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import app from "../../src/app.js";
import {
  ATTACHMENT_KEY_PREFIX,
  attachments,
} from "../../src/modules/attachment/attachment.model.js";
import {
  cleanupAttachments,
  cutoffFor,
} from "../../src/modules/attachment/attachmentCleanup.js";
import { API, createVerifiedUser, userData } from "./helpers.js";
import { adminQuery, appClient, cleanerUrl, countRows } from "./database.js";

const env = (name: string) => process.env[name] as string;

const s3 = new S3Client({
  endpoint: env("S3_ENDPOINT"),
  region: env("S3_REGION"),
  forcePathStyle: true,
  credentials: {
    accessKeyId: env("S3_ACCESS_KEY_ID"),
    secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
  },
});

afterAll(() => {
  s3.destroy();
});

let bucket: string;

beforeEach(async () => {
  bucket = `cleanup-${randomUUID()}`;
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
});

const putObject = async (key: string) => {
  await s3.send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: "%PDF" }),
  );
};

const objectExists = async (key: string) => {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    if ((err as Error).name === "NotFound") {
      return false;
    }
    throw err;
  }
};

const everything = () => new Date(Date.now() + 60_000);

const run = (olderThan: Date, apply: boolean) =>
  cleanupAttachments(
    cleanerUrl(),
    {
      endpoint: env("S3_ENDPOINT"),
      region: env("S3_REGION"),
      bucket,
      accessKeyId: env("S3_ACCESS_KEY_ID"),
      secretAccessKey: env("S3_SECRET_ACCESS_KEY"),
      forcePathStyle: true,
    },
    { olderThan, apply },
  );

const createPatientWithRecord = async () => {
  const user = await createVerifiedUser();
  const agent = request.agent(app);

  await agent
    .post(`${API}/auth/signin`)
    .send({ email: userData.email, password: userData.password })
    .expect(200);

  const patient = await agent
    .post(`${API}/patients`)
    .send({ name: "José da Silva", birthDate: "1950-03-15" })
    .expect(201);
  const record = await agent
    .post(`${API}/patients/${patient.body.id}/records`)
    .send({ content: "Texto" })
    .expect(201);

  return {
    ownerId: user.id,
    patientId: patient.body.id as string,
    recordId: record.body.id as string,
  };
};

type Scope = Awaited<ReturnType<typeof createPatientWithRecord>>;

const insertAttachment = async (
  scope: Scope,
  { linked = false, stored = true } = {},
) => {
  const key = `${ATTACHMENT_KEY_PREFIX}${randomUUID()}`;
  const { rows } = await adminQuery(
    `INSERT INTO attachments
      (owner_id, patient_id, author_id, file_name, content_type, size, sha256, storage_key)
     VALUES ($1, $2, $1, 'exame.pdf', 'application/pdf', 4, 'hash', $3)
     RETURNING id`,
    [scope.ownerId, scope.patientId, key],
  );
  const id = rows[0].id as string;

  if (linked) {
    await adminQuery(`UPDATE attachments SET record_id = $1 WHERE id = $2`, [
      scope.recordId,
      id,
    ]);
  }

  if (stored) {
    await putObject(key);
  }

  return { id, key };
};

const attachmentExists = async (id: string) =>
  (await countRows(attachments, eq(attachments.id, id))) === 1;

describe("Attachment cleanup", () => {
  it("should remove attachments never linked to a record, with their files", async () => {
    const scope = await createPatientWithRecord();
    const abandoned = await insertAttachment(scope);
    const linked = await insertAttachment(scope, { linked: true });

    const result = await run(everything(), true);

    expect(result).toEqual({
      abandonedAttachments: 1,
      orphanObjects: 0,
      failedObjects: 0,
    });
    expect(await attachmentExists(abandoned.id)).toBe(false);
    expect(await objectExists(abandoned.key)).toBe(false);
    expect(await attachmentExists(linked.id)).toBe(true);
    expect(await objectExists(linked.key)).toBe(true);
  });

  it("should remove files without an attachment, only under the attachments prefix", async () => {
    const scope = await createPatientWithRecord();
    const linked = await insertAttachment(scope, { linked: true });
    const orphan = `${ATTACHMENT_KEY_PREFIX}${randomUUID()}`;
    const outside = `other/${randomUUID()}`;
    await putObject(orphan);
    await putObject(outside);

    const result = await run(everything(), true);

    expect(result).toEqual({
      abandonedAttachments: 0,
      orphanObjects: 1,
      failedObjects: 0,
    });
    expect(await objectExists(orphan)).toBe(false);
    expect(await objectExists(outside)).toBe(true);
    expect(await objectExists(linked.key)).toBe(true);
  });

  it("should only report what it would remove without --apply", async () => {
    const scope = await createPatientWithRecord();
    const abandoned = await insertAttachment(scope);
    const orphan = `${ATTACHMENT_KEY_PREFIX}${randomUUID()}`;
    await putObject(orphan);

    const result = await run(everything(), false);

    expect(result).toEqual({
      abandonedAttachments: 1,
      orphanObjects: 1,
      failedObjects: 0,
    });
    expect(await attachmentExists(abandoned.id)).toBe(true);
    expect(await objectExists(abandoned.key)).toBe(true);
    expect(await objectExists(orphan)).toBe(true);
  });

  it("should keep attachments and files newer than the cutoff", async () => {
    const scope = await createPatientWithRecord();
    const abandoned = await insertAttachment(scope);
    const orphan = `${ATTACHMENT_KEY_PREFIX}${randomUUID()}`;
    await putObject(orphan);

    const result = await run(cutoffFor(1), true);

    expect(result).toEqual({
      abandonedAttachments: 0,
      orphanObjects: 0,
      failedObjects: 0,
    });
    expect(await attachmentExists(abandoned.id)).toBe(true);
    expect(await objectExists(abandoned.key)).toBe(true);
    expect(await objectExists(orphan)).toBe(true);
  });

  it("should go through every batch of abandoned attachments", async () => {
    const scope = await createPatientWithRecord();
    await adminQuery(
      `INSERT INTO attachments
        (owner_id, patient_id, author_id, file_name, content_type, size, sha256, storage_key)
       SELECT $1, $2, $1, 'exame.pdf', 'application/pdf', 4, 'hash', $3 || gen_random_uuid()
       FROM generate_series(1, 205)`,
      [scope.ownerId, scope.patientId, ATTACHMENT_KEY_PREFIX],
    );

    expect((await run(everything(), false)).abandonedAttachments).toBe(205);
    expect((await run(everything(), true)).abandonedAttachments).toBe(205);
    expect(await countRows(attachments)).toBe(0);
  });

  describe("database role", () => {
    let cleaner: pg.Client;

    beforeEach(async () => {
      cleaner = new pg.Client({ connectionString: cleanerUrl() });
      await cleaner.connect();
    });

    afterEach(async () => {
      await cleaner.end();
    });

    it("should only see attachments without a record", async () => {
      const scope = await createPatientWithRecord();
      const abandoned = await insertAttachment(scope);
      await insertAttachment(scope, { linked: true });

      const { rows } = await cleaner.query("SELECT id FROM attachments");

      expect(rows).toEqual([{ id: abandoned.id }]);
    });

    it("should not read file names or other tables", async () => {
      await expect(
        cleaner.query("SELECT file_name FROM attachments"),
      ).rejects.toThrow("permission denied");

      for (const table of ["patients", "records", "record_versions", "users"]) {
        await expect(
          cleaner.query(`SELECT id FROM ${table} LIMIT 1`),
        ).rejects.toThrow("permission denied");
      }
    });

    it("should not delete, update or insert attachments linked to a record", async () => {
      const scope = await createPatientWithRecord();
      const linked = await insertAttachment(scope, { linked: true });

      const deleted = await cleaner.query(
        "DELETE FROM attachments WHERE id = $1",
        [linked.id],
      );

      expect(deleted.rowCount).toBe(0);
      expect(await attachmentExists(linked.id)).toBe(true);
      await expect(
        cleaner.query("UPDATE attachments SET record_id = NULL"),
      ).rejects.toThrow("permission denied");
      await expect(
        cleaner.query(
          `INSERT INTO attachments
            (owner_id, patient_id, author_id, file_name, content_type, size, sha256, storage_key)
           VALUES ($1, $2, $1, 'a.pdf', 'application/pdf', 1, 'hash', 'attachments/x')`,
          [scope.ownerId, scope.patientId],
        ),
      ).rejects.toThrow("permission denied");
    });

    it("should tell which storage keys are in use, linked or not", async () => {
      const scope = await createPatientWithRecord();
      const abandoned = await insertAttachment(scope);
      const linked = await insertAttachment(scope, { linked: true });

      const { rows } = await cleaner.query(
        "SELECT attachment_storage_keys_in_use($1::text[]) AS storage_key",
        [[abandoned.key, linked.key, `${ATTACHMENT_KEY_PREFIX}missing`]],
      );

      expect(rows.map((row) => row.storage_key).sort()).toEqual(
        [abandoned.key, linked.key].sort(),
      );
    });

    it("should not let the API role check storage keys", async () => {
      const client = await appClient();

      try {
        await expect(
          client.query("SELECT attachment_storage_keys_in_use($1::text[])", [
            ["attachments/x"],
          ]),
        ).rejects.toThrow("permission denied");
      } finally {
        client.release();
      }
    });
  });

  it("should reject deleting an attachment linked to a record, even for the schema owner", async () => {
    const scope = await createPatientWithRecord();
    const linked = await insertAttachment(scope, { linked: true });

    await expect(
      adminQuery("DELETE FROM attachments WHERE id = $1", [linked.id]),
    ).rejects.toThrow("An attachment linked to a record cannot be deleted");
  });
});
