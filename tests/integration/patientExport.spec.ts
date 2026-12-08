import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { ExifTool } from "exiftool-vendored";
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import yauzl from "yauzl";

import app from "../../src/app.js";
import { auditLogs } from "../../src/modules/audit/auditLog.model.js";
import { buildPatientExportPdf } from "../../src/modules/patient/patientExport.pdf.js";
import { API, createVerifiedUser, findAuditLogs, userData } from "./helpers.js";
import { adminQuery } from "./database.js";

vi.mock(
  "../../src/modules/patient/patientExport.pdf.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../src/modules/patient/patientExport.pdf.js")
      >();
    return {
      ...actual,
      buildPatientExportPdf: vi.fn(actual.buildPatientExportPdf),
    };
  },
);

type Agent = ReturnType<typeof request.agent>;

const execFileAsync = promisify(execFile);
const exiftool = new ExifTool({ maxProcs: 1 });

afterAll(async () => {
  await exiftool.end();
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = readFileSync(
  new URL("../fixtures/attachments/document.pdf", import.meta.url),
);

const signedInAgent = async (overrides: Partial<typeof userData> = {}) => {
  const user = await createVerifiedUser(overrides);
  const agent = request.agent(app);

  await agent
    .post(`${API}/auth/signin`)
    .send({
      email: overrides.email ?? userData.email,
      password: userData.password,
    })
    .expect(200);

  return { user, agent };
};

const patientUrl = (patientId: string) => `${API}/patients/${patientId}`;
const exportUrl = (patientId: string) => `${patientUrl(patientId)}/export`;

const createPatient = async (agent: Agent, withConsent = true) => {
  const response = await agent
    .post(`${API}/patients`)
    .send({
      name: "José da Silva",
      birthDate: "1950-03-15",
      cpf: "52998224725",
    })
    .expect(201);
  const patientId = response.body.id as string;

  if (withConsent) {
    await agent
      .post(`${patientUrl(patientId)}/consents`)
      .send({ type: "image_capture", method: "written", grantor: "patient" })
      .expect(201);
  }

  return patientId;
};

const upload = async (
  agent: Agent,
  patientId: string,
  file: Buffer,
  filename: string,
) => {
  const response = await agent
    .post(`${patientUrl(patientId)}/attachments`)
    .attach("file", file, { filename })
    .expect(201);

  return response.body as { id: string; sha256: string };
};

const createRecord = async (
  agent: Agent,
  patientId: string,
  body: { content?: string; attachmentIds?: string[] },
) => {
  const response = await agent
    .post(`${patientUrl(patientId)}/records`)
    .send(body)
    .expect(201);

  return response.body.id as string;
};

const binary = (
  res: NodeJS.ReadableStream,
  callback: (err: Error | null, body: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
};

const download = (agent: Agent, patientId: string) =>
  agent.get(exportUrl(patientId)).buffer(true).parse(binary);

const unzip = (zip: Buffer) =>
  new Promise<Map<string, Buffer>>((resolve, reject) => {
    const files = new Map<string, Buffer>();

    yauzl.fromBuffer(zip, { lazyEntries: true }, (err, zipFile) => {
      if (err) {
        return reject(err);
      }

      zipFile.on("entry", (entry: yauzl.Entry) => {
        zipFile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) {
            return reject(streamErr);
          }

          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => {
            files.set(entry.fileName, Buffer.concat(chunks));
            zipFile.readEntry();
          });
        });
      });
      zipFile.on("end", () => resolve(files));
      zipFile.on("error", reject);
      zipFile.readEntry();
    });
  });

const sha256 = (file: Buffer) =>
  createHash("sha256").update(file).digest("hex");

const exportData = () => {
  const call = vi.mocked(buildPatientExportPdf).mock.calls.at(-1);

  if (!call) {
    throw new Error("The export PDF was not built");
  }

  return call[0];
};

describe("Patient export", () => {
  it("should export the active records with their files and audit it", async () => {
    const { user, agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    const photo = await upload(agent, patientId, PNG, "ferida maria.png");
    const report = await upload(agent, patientId, PDF, "laudo.pdf");
    await createRecord(agent, patientId, {
      content: "Curativo realizado.",
      attachmentIds: [photo.id, report.id],
    });
    const editedId = await createRecord(agent, patientId, {
      content: "Primeira versão.",
    });
    await agent
      .put(`${patientUrl(patientId)}/records/${editedId}`)
      .send({ content: "Versão corrigida: PA ≥ 140.", version: 1 })
      .expect(200);
    const voidedId = await createRecord(agent, patientId, {
      content: "Registro no paciente errado.",
    });
    await agent
      .post(`${patientUrl(patientId)}/records/${voidedId}/void`)
      .send({ reason: "wrong_patient" })
      .expect(200);

    const response = await download(agent, patientId).expect(200);

    expect(response.headers["content-type"]).toBe("application/zip");
    expect(response.headers["content-disposition"]).toMatch(
      new RegExp(
        `^attachment; filename="?historico-paciente-${patientId}-\\d{4}-\\d{2}-\\d{2}\\.zip"?$`,
      ),
    );
    expect(response.headers["cache-control"]).toContain("no-store");

    const files = await unzip(response.body as Buffer);
    expect([...files.keys()].sort()).toEqual(
      [
        "historico.pdf",
        `anexos/${photo.id}-ferida maria.png`,
        `anexos/${report.id}-laudo.pdf`,
      ].sort(),
    );
    expect(sha256(files.get(`anexos/${photo.id}-ferida maria.png`)!)).toBe(
      photo.sha256,
    );
    expect(sha256(files.get(`anexos/${report.id}-laudo.pdf`)!)).toBe(
      report.sha256,
    );

    const data = exportData();
    expect(data.generatedBy).toEqual({
      name: "Maria Silva",
      coren: "123456",
      corenState: "SP",
    });
    expect(data.patient).toMatchObject({
      name: "José da Silva",
      birthDate: "1950-03-15",
      cpf: "52998224725",
    });
    expect(data.consents).toEqual([
      expect.objectContaining({
        type: "image_capture",
        method: "written",
        needsRenewal: false,
      }),
    ]);
    expect(data.records.map((record) => record.content)).toEqual([
      "Curativo realizado.",
      "Versão corrigida: PA ≥ 140.",
    ]);
    expect(data.records[0]?.editedAt).toBeNull();
    expect(data.records[1]?.editedAt).toBeInstanceOf(Date);
    expect(data.records[0]?.attachments).toEqual([
      expect.objectContaining({
        fileName: "ferida maria.png",
        archivePath: `anexos/${photo.id}-ferida maria.png`,
      }),
      expect.objectContaining({
        fileName: "laudo.pdf",
        archivePath: `anexos/${report.id}-laudo.pdf`,
      }),
    ]);

    const logs = await findAuditLogs(eq(auditLogs.action, "patient.export"));
    expect(logs).toEqual([
      expect.objectContaining({
        userId: user.id,
        resourceType: "patient",
        resourceId: patientId,
        patientId,
      }),
    ]);
  });

  it("should produce a valid PDF without the patient in its metadata", async () => {
    const { agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    await createRecord(agent, patientId, { content: "Ação: lesão ≥ 2 cm." });

    const response = await download(agent, patientId).expect(200);
    const pdf = (await unzip(response.body as Buffer)).get("historico.pdf")!;

    const dir = await mkdtemp(join(tmpdir(), "patient-export-test-"));
    const path = join(dir, "historico.pdf");

    try {
      await writeFile(path, pdf);
      await execFileAsync("qpdf", ["--check", path]);
      const tags = await exiftool.read(path);

      expect(tags.PageCount).toBeGreaterThanOrEqual(1);
      expect(tags.Title).toBe("Histórico do paciente");
      expect(JSON.stringify(tags)).not.toContain("José");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("should leave out photos without image consent and keep PDFs", async () => {
    const { agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    const photo = await upload(agent, patientId, PNG, "foto.png");
    const report = await upload(agent, patientId, PDF, "laudo.pdf");
    await createRecord(agent, patientId, {
      attachmentIds: [photo.id, report.id],
    });
    const [consent] = (
      await agent.get(`${patientUrl(patientId)}/consents`).expect(200)
    ).body;
    await agent
      .post(`${patientUrl(patientId)}/consents/${consent.id}/revoke`)
      .expect(200);

    const response = await download(agent, patientId).expect(200);

    const files = await unzip(response.body as Buffer);
    expect([...files.keys()].sort()).toEqual(
      ["historico.pdf", `anexos/${report.id}-laudo.pdf`].sort(),
    );

    const data = exportData();
    expect(data.consents).toEqual([]);
    expect(data.records[0]?.attachments).toEqual([
      expect.objectContaining({ fileName: "foto.png", archivePath: null }),
      expect.objectContaining({
        fileName: "laudo.pdf",
        archivePath: `anexos/${report.id}-laudo.pdf`,
      }),
    ]);
  });

  it("should keep the files inside the attachments folder whatever their name", async () => {
    const { agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    const report = await upload(agent, patientId, PDF, "../../etc/passwd.pdf");
    await createRecord(agent, patientId, { attachmentIds: [report.id] });

    const response = await download(agent, patientId).expect(200);

    const names = [...(await unzip(response.body as Buffer)).keys()];
    const attachmentName = names.find((name) => name.startsWith("anexos/"));
    expect(attachmentName).toBeDefined();
    expect(attachmentName?.split("/")).toHaveLength(2);
    expect(attachmentName).not.toContain("..");
  });

  it("should export an archived patient without records", async () => {
    const { agent } = await signedInAgent();
    const patientId = await createPatient(agent, false);
    await agent.post(`${patientUrl(patientId)}/archive`).expect(200);

    const response = await download(agent, patientId).expect(200);

    expect([...(await unzip(response.body as Buffer)).keys()]).toEqual([
      "historico.pdf",
    ]);
    expect(exportData()).toMatchObject({
      records: [],
      patient: { archivedAt: expect.any(Date) },
    });
  });

  it("should abort the download when a file cannot be read from the storage", async () => {
    const { user, agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    const recordId = await createRecord(agent, patientId, { content: "Texto" });
    const [missing] = (
      await adminQuery(
        `INSERT INTO attachments
          (owner_id, patient_id, author_id, file_name, content_type, size, sha256, storage_key)
         VALUES ($1, $2, $1, 'perdido.pdf', 'application/pdf', 10, 'hash', 'attachments/missing')
         RETURNING id`,
        [user.id, patientId],
      )
    ).rows;
    await adminQuery(`UPDATE attachments SET record_id = $1 WHERE id = $2`, [
      recordId,
      missing.id,
    ]);

    await expect(download(agent, patientId)).rejects.toThrow();
  });

  it("should not let another nurse export the patient", async () => {
    const { agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    const { agent: other } = await signedInAgent({
      email: "ana@example.com",
      coren: "654321",
    });

    const response = await other.get(exportUrl(patientId)).expect(404);

    expect(response.body).toMatchObject({ code: "PATIENT_NOT_FOUND" });
    expect(await findAuditLogs(eq(auditLogs.action, "patient.export"))).toEqual(
      [],
    );
  });

  it("should require authentication", async () => {
    await request(app)
      .get(exportUrl("0190a3b8-6f5e-7000-8000-000000000000"))
      .expect(401);
  });
});
