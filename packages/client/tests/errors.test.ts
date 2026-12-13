import { describe, expect, it } from "vitest";
import {
  GrantRequiredError,
  WorkbenchHttpError,
  formatErrorNotice,
  parseHttpError,
} from "../src/errors";

describe("parseHttpError", () => {
  it("parses the unified Rust ApiError envelope", () => {
    const err = parseHttpError(
      409,
      JSON.stringify({
        code: "CONFLICT",
        message: "Collection revision mismatch",
        messageKey: "error.conflict.revision",
        traceId: "trace-42",
        retryable: false,
        details: { kind: "workflowModeError", modeErrorCode: "REVISION_MISMATCH", field: "revision" },
      }),
    );

    expect(err).toBeInstanceOf(WorkbenchHttpError);
    expect(err).not.toBeInstanceOf(GrantRequiredError);
    expect(err.code).toBe("CONFLICT");
    expect(err.status).toBe(409);
    expect(err.retryable).toBe(false);
    expect(err.messageKey).toBe("error.conflict.revision");
    expect(err.traceId).toBe("trace-42");
    expect(err.message).toBe("Collection revision mismatch");
    expect(err.details).toEqual({
      kind: "workflowModeError",
      modeErrorCode: "REVISION_MISMATCH",
      field: "revision",
    });

    const notice = formatErrorNotice(err);
    expect(notice.messageKey).toBe("error.conflict.revision");
    expect(notice.traceId).toBe("trace-42");
  });

  it("constructs GrantRequiredError for GRANT_REQUIRED responses", () => {
    const err = parseHttpError(
      403,
      JSON.stringify({
        code: "GRANT_REQUIRED",
        message: "Agent needs explicit access to scene",
        retryable: false,
        details: {
          kind: "grantRequired",
          resourceKind: "scene",
          resourceId: "scene-42",
          suggestedAccess: "read",
        },
      }),
    );

    expect(err).toBeInstanceOf(GrantRequiredError);
    if (!(err instanceof GrantRequiredError)) {
      throw new Error("Expected GrantRequiredError");
    }
    expect(err.code).toBe("GRANT_REQUIRED");
    expect(err.grant).toEqual({
      resourceKind: "scene",
      resourceId: "scene-42",
      suggestedAccess: "read",
    });
  });

  it("does not parse legacy error shapes as structured envelopes", () => {
    const raw = JSON.stringify({ error: "legacy error", detail: "legacy detail" });
    const err = parseHttpError(400, raw);

    expect(err.code).toBe("BAD_REQUEST");
    expect(err.status).toBe(400);
    expect(err.message).toBe(raw);
    expect(err.details).toBeUndefined();
  });

  it("maps non-JSON HTTP failures to status-derived codes and retryability", () => {
    const gateway = parseHttpError(503, "Service Unavailable");
    expect(gateway.code).toBe("UPSTREAM_ERROR");
    expect(gateway.retryable).toBe(true);
    expect(gateway.message).toBe("Service Unavailable");

    const empty = parseHttpError(401, "");
    expect(empty.code).toBe("UNAUTHORIZED");
    expect(empty.retryable).toBe(false);
    expect(empty.message).toBe("Request failed (401)");
  });
});

describe("formatErrorNotice", () => {
  it("preserves GrantRequiredError details and grant metadata", () => {
    const err = new GrantRequiredError("Access required", {
      status: 403,
      retryable: false,
      details: {
        kind: "grantRequired",
        resourceKind: "run",
        resourceId: "run-9",
        suggestedAccess: "read",
      },
      grant: { resourceKind: "run", resourceId: "run-9", suggestedAccess: "read" },
    });

    const notice = formatErrorNotice(err);
    expect(notice.message).toBe("Access required");
    expect(notice.code).toBe("GRANT_REQUIRED");
    expect(notice.grantRequired).toEqual({
      resourceKind: "run",
      resourceId: "run-9",
      suggestedAccess: "read",
    });
    expect(notice.detail).toContain("run-9");
  });

  it("pretty-prints structured details and omits undefined details", () => {
    const rich = new WorkbenchHttpError("Validation failed", {
      code: "VALIDATION_ERROR",
      status: 422,
      retryable: false,
      details: { kind: "workflowModeError", modeErrorCode: "INVALID_STEPS", field: "steps" },
    });
    const richNotice = formatErrorNotice(rich);
    expect(richNotice.code).toBe("VALIDATION_ERROR");
    expect(richNotice.detail).toContain('"field": "steps"');

    const minimal = new WorkbenchHttpError("Not found", {
      code: "NOT_FOUND",
      status: 404,
      retryable: false,
    });
    expect(formatErrorNotice(minimal)).toEqual({
      message: "Not found",
      code: "NOT_FOUND",
    });
  });

  it("promotes long non-HTTP errors to detail", () => {
    const longMessage = "x".repeat(95);
    expect(formatErrorNotice(new Error(longMessage))).toEqual({
      message: longMessage,
      detail: longMessage,
    });
  });
});
