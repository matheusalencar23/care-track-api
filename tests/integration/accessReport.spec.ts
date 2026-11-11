import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import app from "../../src/app.js";
import {
  generateAccessReport,
  parseAccessReportArgs,
} from "../../src/modules/audit/accessReport.js";
import { API, createVerifiedUser, userData } from "./helpers.js";
import { adminQuery, auditorUrl } from "./database.js";

type Agent = ReturnType<typeof request.agent>;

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

const createPatient = async (agent: Agent) => {
  const response = await agent
    .post(`${API}/patients`)
    .send({ name: "José da Silva", birthDate: "1950-03-15" })
    .expect(201);

  return response.body.id as string;
};

interface JsonReport {
  generatedAt: string;
  filters: Record<string, string | null>;
  entries: Record<string, string | null>[];
  total: number;
}

describe("Access report", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "access-report-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const report = async (args: string[]) => {
    const out = join(dir, `report-${Math.random()}`);
    const options = parseAccessReportArgs([...args, "--out", out]);
    const result = await generateAccessReport(auditorUrl(), options);

    return { out, result };
  };

  const jsonReport = async (args: string[]) => {
    const { out } = await report(args);
    return JSON.parse(await readFile(out, "utf8")) as JsonReport;
  };

  it("should list who accessed a patient, oldest first, with the professional", async () => {
    const { user, agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    await agent.get(`${API}/patients/${patientId}`).expect(200);
    const { agent: other } = await signedInAgent({
      email: "ana@example.com",
      coren: "654321",
    });
    await createPatient(other);

    const { out, result } = await report(["--patient", patientId]);
    const content = JSON.parse(await readFile(out, "utf8")) as JsonReport;

    expect(result.entries).toBe(2);
    expect(content.total).toBe(2);
    expect(content.filters).toEqual({
      patientId,
      userId: null,
      from: null,
      to: null,
    });
    expect(content.entries.map((entry) => entry["action"])).toEqual([
      "patient.create",
      "patient.read",
    ]);
    expect(content.entries[0]).toEqual({
      occurredAt: expect.stringMatching(/Z$/),
      userId: user.id,
      userName: "Maria Silva",
      userCoren: "123456",
      userCorenState: "SP",
      action: "patient.create",
      resourceType: "patient",
      resourceId: patientId,
      patientId,
      ip: expect.any(String),
      requestId: expect.any(String),
    });
    expect((await stat(out)).mode & 0o777).toBe(0o600);
  });

  it("should filter by professional and period", async () => {
    const { user, agent } = await signedInAgent();
    await createPatient(agent);
    const { user: other, agent: otherAgent } = await signedInAgent({
      email: "ana@example.com",
      coren: "654321",
    });
    await createPatient(otherAgent);

    const byUser = await jsonReport(["--user", other.id]);
    expect(byUser.entries.length).toBeGreaterThan(0);
    expect(new Set(byUser.entries.map((entry) => entry["userId"]))).toEqual(
      new Set([other.id]),
    );

    const future = await jsonReport([
      "--user",
      user.id,
      "--from",
      "2999-01-01",
    ]);
    expect(future).toMatchObject({ entries: [], total: 0 });
  });

  it("should export a CSV that spreadsheets cannot run as a formula", async () => {
    const { user, agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    await adminQuery(`UPDATE users SET name = $1 WHERE id = $2`, [
      '=HYPERLINK("http://x","Maria, a enfermeira")',
      user.id,
    ]);

    const { out } = await report(["--patient", patientId, "--format", "csv"]);
    const content = await readFile(out, "utf8");
    const lines = content.split("\r\n");

    expect(content.startsWith("﻿")).toBe(true);
    expect(lines[0]).toBe(
      "﻿occurredAt,userId,userName,userCoren,userCorenState,action,resourceType,resourceId,patientId,ip,requestId",
    );
    expect(lines[1]).toContain(
      `,"'=HYPERLINK(""http://x"",""Maria, a enfermeira"")",123456,SP,patient.create,`,
    );
    expect(lines.at(-1)).toBe("");
  });

  it("should page through more entries than one batch without repeating any", async () => {
    const { user, agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    await adminQuery(
      `INSERT INTO audit_logs (user_id, action, resource_type, patient_id, request_id, created_at)
       SELECT $1, 'patient.read', 'patient', $2, 'bulk-' || i, '2026-01-01T10:00:00.123456Z'
       FROM generate_series(1, 1500) AS i`,
      [user.id, patientId],
    );

    const content = await jsonReport(["--patient", patientId]);
    const bulk = content.entries
      .map((entry) => entry["requestId"])
      .filter((id) => id?.startsWith("bulk-"));

    expect(content.total).toBe(1501);
    expect(new Set(bulk).size).toBe(1500);
  });

  it("should not overwrite an existing file", async () => {
    const { agent } = await signedInAgent();
    const patientId = await createPatient(agent);
    const out = join(dir, "existente.json");
    await writeFile(out, "conteúdo anterior");

    await expect(
      generateAccessReport(
        auditorUrl(),
        parseAccessReportArgs(["--patient", patientId, "--out", out]),
      ),
    ).rejects.toThrow("EEXIST");
    expect(await readFile(out, "utf8")).toBe("conteúdo anterior");
  });

  it("should only let the auditor role read the audit and who did it", async () => {
    const client = new pg.Client({ connectionString: auditorUrl() });
    await client.connect();

    try {
      await expect(
        client.query("SELECT id FROM audit_logs"),
      ).resolves.toBeDefined();
      await expect(
        client.query("SELECT id, name, coren, coren_state FROM users"),
      ).resolves.toBeDefined();

      for (const query of [
        "SELECT email FROM users",
        "SELECT password_hash FROM users",
        "SELECT id FROM patients",
        "SELECT id FROM records",
        "SELECT id FROM attachments",
        "INSERT INTO audit_logs (user_id, action, resource_type) VALUES (gen_random_uuid(), 'auth.signin', 'user')",
      ]) {
        await expect(client.query(query)).rejects.toThrow("permission denied");
      }
    } finally {
      await client.end();
    }
  });
});
