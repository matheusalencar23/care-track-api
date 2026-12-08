import { describe, expect, it } from "vitest";
import { ZodError } from "zod";

import {
  cutoffFor,
  parseAttachmentCleanupArgs,
} from "../../src/modules/attachment/attachmentCleanup.js";

const issues = (args: string[]) => {
  try {
    parseAttachmentCleanupArgs(args);
  } catch (err) {
    if (err instanceof ZodError) {
      return err.issues.map((issue) => issue.message);
    }
    throw err;
  }
  return [];
};

describe("parseAttachmentCleanupArgs", () => {
  it("should default to a dry run of attachments older than 24 hours", () => {
    expect(parseAttachmentCleanupArgs([])).toEqual({
      olderThanHours: 24,
      apply: false,
    });
  });

  it("should read the age and the apply flag", () => {
    expect(
      parseAttachmentCleanupArgs(["--older-than-hours", "48", "--apply"]),
    ).toEqual({ olderThanHours: 48, apply: true });
  });

  it.each(["0", "-1", "1.5", "abc", ""])(
    "should reject %j as the age",
    (value) => {
      expect(issues([`--older-than-hours=${value}`]).length).toBe(1);
    },
  );

  it("should reject unknown options", () => {
    expect(() => parseAttachmentCleanupArgs(["--force"])).toThrow(
      expect.objectContaining({ code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" }),
    );
  });
});

describe("cutoffFor", () => {
  it("should subtract the hours from now", () => {
    expect(cutoffFor(24, new Date("2026-12-08T12:00:00Z")).toISOString()).toBe(
      "2026-12-07T12:00:00.000Z",
    );
  });
});
