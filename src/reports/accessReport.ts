import { ZodError } from "zod";
import {
  generateAccessReport,
  parseAccessReportArgs,
} from "../modules/audit/accessReport.js";
import { AppLogger } from "../shared/appLogger.js";
import { errorDetails } from "../shared/errorDetails.js";

const connectionString = process.env["AUDIT_DATABASE_URL"];

if (!connectionString) {
  AppLogger.error("Missing required environment variable: AUDIT_DATABASE_URL");
  process.exit(1);
}

try {
  const options = parseAccessReportArgs(process.argv.slice(2));
  const { entries } = await generateAccessReport(connectionString, options);

  AppLogger.info("Access report generated", {
    patientId: options.patient ?? null,
    userId: options.user ?? null,
    from: options.from?.toISOString() ?? null,
    to: options.to?.toISOString() ?? null,
    format: options.format,
    entries,
  });
} catch (err) {
  const code = (err as { code?: unknown }).code;

  if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) {
    AppLogger.error("Invalid access report options", {
      issues: [(err as Error).message],
    });
  } else if (err instanceof ZodError) {
    AppLogger.error("Invalid access report options", {
      issues: err.issues.map((issue) => issue.message),
    });
  } else {
    AppLogger.error("Access report failed", errorDetails(err));
  }

  process.exitCode = 1;
}
