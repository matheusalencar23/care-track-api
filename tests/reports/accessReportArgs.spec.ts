import { describe, expect, it } from "vitest";
import { ZodError } from "zod";

import { parseAccessReportArgs } from "../../src/modules/audit/accessReport.js";

const PATIENT = "0190a3b8-6f5e-7000-8000-000000000000";

const issues = (args: string[]) => {
  try {
    parseAccessReportArgs(args);
  } catch (err) {
    if (err instanceof ZodError) {
      return err.issues.map((issue) => issue.message);
    }
    throw err;
  }
  return [];
};

describe("parseAccessReportArgs", () => {
  it("should read the filters with JSON as the default format", () => {
    expect(
      parseAccessReportArgs(["--patient", PATIENT, "--out", "r.json"]),
    ).toEqual({ patient: PATIENT, format: "json", out: "r.json" });
  });

  it("should read dates in the Brazilian time zone and include the whole last day", () => {
    const options = parseAccessReportArgs([
      "--patient",
      PATIENT,
      "--from",
      "2026-11-01",
      "--to",
      "2026-11-30",
      "--format",
      "csv",
      "--out",
      "r.csv",
    ]);

    expect(options.from?.toISOString()).toBe("2026-11-01T03:00:00.000Z");
    expect(options.to?.toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(options.format).toBe("csv");
  });

  it("should accept a date and time with time zone", () => {
    const options = parseAccessReportArgs([
      "--user",
      PATIENT,
      "--from",
      "2026-11-01T10:00:00Z",
      "--out",
      "r.json",
    ]);

    expect(options.from?.toISOString()).toBe("2026-11-01T10:00:00.000Z");
  });

  it.each([
    [["--out", "r.json"], "Informe --patient, --user ou os dois"],
    [["--patient", PATIENT], "--out é obrigatório"],
    [["--patient", "x", "--out", "r.json"], "--patient deve ser um UUID"],
    [
      ["--patient", PATIENT, "--format", "xml", "--out", "r.json"],
      "--format deve ser json ou csv",
    ],
    [
      ["--patient", PATIENT, "--from", "01/11/2026", "--out", "r.json"],
      "--from deve ser uma data (AAAA-MM-DD) ou data e hora ISO 8601 com fuso",
    ],
    [
      [
        "--patient",
        PATIENT,
        "--from",
        "2026-11-30",
        "--to",
        "2026-11-01",
        "--out",
        "r.json",
      ],
      "--from deve ser anterior a --to",
    ],
  ])("should reject %j", (args, message) => {
    expect(issues(args)).toContain(message);
  });

  it("should reject unknown options", () => {
    expect(() =>
      parseAccessReportArgs([
        "--patient",
        PATIENT,
        "--email",
        "x",
        "--out",
        "r",
      ]),
    ).toThrow("Unknown option '--email'");
  });
});
