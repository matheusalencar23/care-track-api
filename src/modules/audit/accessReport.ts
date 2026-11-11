import { open, rm } from "node:fs/promises";
import { parseArgs } from "node:util";
import { and, asc, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import z from "zod";
import { users } from "../user/user.model.js";
import { auditLogs } from "./auditLog.model.js";

const BATCH_SIZE = 1_000;
const UTF8_BOM = "\uFEFF";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const BRAZIL_OFFSET = "-03:00";
const DAY_MS = 24 * 60 * 60 * 1000;

const ACCESS_REPORT_FORMATS = ["json", "csv"] as const;

const instantSchema = (name: string, endOfDay: boolean) =>
  z
    .string(`${name} inválido`)
    .refine(
      (value) =>
        DATE_ONLY.test(value) ||
        z.iso.datetime({ offset: true }).safeParse(value).success,
      `${name} deve ser uma data (AAAA-MM-DD) ou data e hora ISO 8601 com fuso`,
    )
    .transform((value) => {
      if (!DATE_ONLY.test(value)) {
        return new Date(value);
      }

      const start = new Date(`${value}T00:00:00${BRAZIL_OFFSET}`);
      return endOfDay ? new Date(start.getTime() + DAY_MS) : start;
    })
    .refine((date) => !Number.isNaN(date.getTime()), `${name} inválido`);

const accessReportOptionsSchema = z
  .object({
    patient: z.uuid("--patient deve ser um UUID").optional(),
    user: z.uuid("--user deve ser um UUID").optional(),
    from: instantSchema("--from", false).optional(),
    to: instantSchema("--to", true).optional(),
    format: z
      .enum(ACCESS_REPORT_FORMATS, "--format deve ser json ou csv")
      .default("json"),
    out: z.string("--out é obrigatório").nonempty("--out é obrigatório"),
  })
  .refine((options) => options.patient || options.user, {
    message: "Informe --patient, --user ou os dois",
  })
  .refine(
    (options) => !options.from || !options.to || options.from < options.to,
    { message: "--from deve ser anterior a --to" },
  );

export type AccessReportOptions = z.infer<typeof accessReportOptionsSchema>;

export const parseAccessReportArgs = (args: string[]) => {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      patient: { type: "string" },
      user: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      format: { type: "string" },
      out: { type: "string" },
    },
  });

  return accessReportOptionsSchema.parse(values);
};

export const ACCESS_REPORT_COLUMNS = [
  "occurredAt",
  "userId",
  "userName",
  "userCoren",
  "userCorenState",
  "action",
  "resourceType",
  "resourceId",
  "patientId",
  "ip",
  "requestId",
] as const;

type AccessReportEntry = Record<
  (typeof ACCESS_REPORT_COLUMNS)[number],
  string | null
>;

const FORMULA_START = /^[=+\-@\t\r]/;

const csvCell = (value: string | null) => {
  if (value === null) {
    return "";
  }

  const safe = FORMULA_START.test(value) ? `'${value}` : value;

  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

const csvLine = (values: (string | null)[]) =>
  `${values.map(csvCell).join(",")}\r\n`;

const filtersOf = (options: AccessReportOptions) => {
  const conditions: SQL[] = [];

  if (options.patient) {
    conditions.push(eq(auditLogs.patientId, options.patient));
  }

  if (options.user) {
    conditions.push(eq(auditLogs.userId, options.user));
  }

  if (options.from) {
    conditions.push(gte(auditLogs.createdAt, options.from));
  }

  if (options.to) {
    conditions.push(lt(auditLogs.createdAt, options.to));
  }

  return conditions;
};

export const generateAccessReport = async (
  connectionString: string,
  options: AccessReportOptions,
) => {
  const pool = new pg.Pool({ connectionString, max: 1 });
  const db = drizzle(pool, { casing: "snake_case" });
  const file = await open(options.out, "wx", 0o600);
  let entries = 0;
  let completed = false;

  try {
    const write = (text: string) => file.write(text);

    if (options.format === "csv") {
      await write(`${UTF8_BOM}${csvLine([...ACCESS_REPORT_COLUMNS])}`);
    } else {
      await write(
        `{"generatedAt":${JSON.stringify(new Date().toISOString())},"filters":${JSON.stringify(
          {
            patientId: options.patient ?? null,
            userId: options.user ?? null,
            from: options.from?.toISOString() ?? null,
            to: options.to?.toISOString() ?? null,
          },
        )},"entries":[`,
      );
    }

    let cursor: string | null = null;

    for (;;) {
      const conditions = filtersOf(options);

      if (cursor) {
        conditions.push(
          sql`(${auditLogs.createdAt}, ${auditLogs.id}) > (
            select cursor.created_at, cursor.id from ${auditLogs} as cursor
            where cursor.id = ${cursor}
          )`,
        );
      }

      const rows = await db
        .select({
          id: auditLogs.id,
          createdAt: auditLogs.createdAt,
          userId: auditLogs.userId,
          userName: users.name,
          userCoren: users.coren,
          userCorenState: users.corenState,
          action: auditLogs.action,
          resourceType: auditLogs.resourceType,
          resourceId: auditLogs.resourceId,
          patientId: auditLogs.patientId,
          ip: auditLogs.ip,
          requestId: auditLogs.requestId,
        })
        .from(auditLogs)
        .innerJoin(users, eq(users.id, auditLogs.userId))
        .where(and(...conditions))
        .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
        .limit(BATCH_SIZE);

      for (const row of rows) {
        const entry: AccessReportEntry = {
          occurredAt: row.createdAt.toISOString(),
          userId: row.userId,
          userName: row.userName,
          userCoren: row.userCoren,
          userCorenState: row.userCorenState,
          action: row.action,
          resourceType: row.resourceType,
          resourceId: row.resourceId,
          patientId: row.patientId,
          ip: row.ip,
          requestId: row.requestId,
        };

        await write(
          options.format === "csv"
            ? csvLine(ACCESS_REPORT_COLUMNS.map((column) => entry[column]))
            : `${entries > 0 ? "," : ""}${JSON.stringify(
                Object.fromEntries(
                  ACCESS_REPORT_COLUMNS.map((column) => [
                    column,
                    entry[column],
                  ]),
                ),
              )}`,
        );
        entries += 1;
      }

      const last = rows.at(-1);

      if (rows.length < BATCH_SIZE || !last) {
        break;
      }

      cursor = last.id;
    }

    if (options.format === "json") {
      await write(`],"total":${entries}}\n`);
    }

    completed = true;
  } finally {
    await file.close();
    await pool.end();

    if (!completed) {
      await rm(options.out, { force: true });
    }
  }

  return { entries };
};
