import { describe, it, expect } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { handleApiError, isRateLimited } from "../../src/services/error-handler.js";

function makeAxiosError(
  status: number,
  data?: unknown,
): AxiosError {
  const headers = new AxiosHeaders();
  const error = new AxiosError("Request failed", undefined, undefined, undefined, {
    status,
    statusText: "Error",
    headers,
    config: { headers } as never,
    data: data ?? {},
  });
  return error;
}

function makeAxiosNetworkError(code: string): AxiosError {
  const error = new AxiosError("Network error");
  error.code = code;
  return error;
}

describe("handleApiError", () => {
  it("returns invalid request message for 400", () => {
    const result = handleApiError(makeAxiosError(400));
    expect(result).toContain("Invalid request");
  });

  it("returns authentication failed message for 401", () => {
    const result = handleApiError(makeAxiosError(401));
    expect(result).toContain("Authentication failed");
  });

  it("returns permission denied message for 403", () => {
    const result = handleApiError(makeAxiosError(403));
    expect(result).toContain("Permission denied");
  });

  it("returns not found message for 404", () => {
    const result = handleApiError(makeAxiosError(404));
    expect(result).toContain("not found");
  });

  it("returns rate limit message for 429", () => {
    const result = handleApiError(makeAxiosError(429));
    expect(result).toContain("Rate limit exceeded");
  });

  it("returns server error with status for 500", () => {
    const result = handleApiError(makeAxiosError(500));
    expect(result).toContain("500");
  });

  it("joins data.messages array in output", () => {
    const result = handleApiError(
      makeAxiosError(400, { messages: ["field required", "invalid format"] }),
    );
    expect(result).toContain("field required, invalid format");
  });

  it("extracts message, detail, and error fields on 422 responses", () => {
    const fromMessage = handleApiError(
      makeAxiosError(422, { message: "Run works for Python, R, Shell files." }),
    );
    expect(fromMessage).toBe("Error: Unprocessable request (422). Run works for Python, R, Shell files.");

    const fromDetail = handleApiError(
      makeAxiosError(422, { detail: "Unsupported script language." }),
    );
    expect(fromDetail).toBe("Error: Unprocessable request (422). Unsupported script language.");

    const fromError = handleApiError(
      makeAxiosError(422, { error: "not_runnable" }),
    );
    expect(fromError).toBe("Error: Unprocessable request (422). not_runnable");

    const fromEmpty = handleApiError(makeAxiosError(422));
    expect(fromEmpty).toBe("Error: Unprocessable request (422). Check your parameters.");
  });

  it("includes policy/scope reason on 403 when present and keeps default when empty", () => {
    const withReason = handleApiError(
      makeAxiosError(403, { message: "Organization policy blocks this model." }),
    );
    expect(withReason).toBe("Error: Permission denied. Organization policy blocks this model.");

    const withoutReason = handleApiError(makeAxiosError(403));
    expect(withoutReason).toBe("Error: Permission denied. You don't have access to this resource.");
  });

  it("includes conflict details on 409 and caps plain-string error bodies", () => {
    const conflict = handleApiError(
      makeAxiosError(409, { message: "A sandbox run is already in progress." }),
    );
    expect(conflict).toBe("Error: Conflict. A sandbox run is already in progress.");

    const longBody = "  " + "x".repeat(500) + "  ";
    const fromString = handleApiError(makeAxiosError(502, longBody));
    expect(fromString).toMatch(/^Error: API request failed \(502\)\. x+\.\.\.$/);
    const detailPart = fromString.replace("Error: API request failed (502). ", "");
    expect(detailPart.length).toBeLessThanOrEqual(400);
  });

  it("never alters generic 401 and 429 guidance even when body includes details", () => {
    const r401 = handleApiError(makeAxiosError(401, { message: "internal token error" }));
    expect(r401).toBe("Error: Authentication failed. Your token may have expired — re-authenticate.");

    const r429 = handleApiError(makeAxiosError(429, { message: "quota bucket X" }));
    expect(r429).toBe("Error: Rate limit exceeded. Please wait before making more requests.");
  });

  it("scrubs credentials from extracted error details", () => {
    const leakedKey = "elnora_live_secretTokenValue1234567890";
    const leakedBearer = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig";
    const r422 = handleApiError(
      makeAxiosError(422, { message: `Rejected key ${leakedKey} and ${leakedBearer}` }),
    );
    expect(r422).not.toContain(leakedKey);
    expect(r422).not.toContain("eyJhbGci");
    expect(r422).toContain("[REDACTED]");

    const r403 = handleApiError(
      makeAxiosError(403, { detail: `Denied for ${leakedKey}` }),
    );
    expect(r403).not.toContain(leakedKey);
    expect(r403).toContain("[REDACTED]");
  });

  it("returns timeout message for ECONNABORTED", () => {
    const result = handleApiError(makeAxiosNetworkError("ECONNABORTED"));
    expect(result).toContain("timed out");
  });

  it("returns service unavailable message for ECONNREFUSED", () => {
    const result = handleApiError(makeAxiosNetworkError("ECONNREFUSED"));
    expect(result).toContain("temporarily unavailable");
  });

  it("falls back to error.message for regular Error", () => {
    const result = handleApiError(new Error("something broke"));
    expect(result).toContain("something broke");
  });

  it("uses String() fallback for non-Error values", () => {
    const result = handleApiError("raw string error");
    expect(result).toContain("raw string error");
  });

  it("shows field errors of a validation answer", () => {
    const title = "One or more validation errors occurred.";
    expect(handleApiError(makeAxiosError(400, { title, status: 400, errors: { Title: ["Too long."] } }))).toBe(
      "Error: Invalid request. Title: Too long.",
    );
    expect(
      handleApiError(makeAxiosError(400, { title, errors: { Title: ["Too long.", "Bad start."], "": ["A body is required."], Other: "x" } })),
    ).toBe("Error: Invalid request. Title: Too long.; Title: Bad start.; A body is required.");
    expect(handleApiError(makeAxiosError(400, { title, errors: {} }))).toBe("Error: Invalid request. Check your parameters.");
  });

  it("scrubs and caps field errors", () => {
    const leakedKey = "elnora_live_secretTokenValue1234567890";
    const result = handleApiError(makeAxiosError(400, { errors: { Key: [`${leakedKey} is not valid`], Name: ["x".repeat(500)] } }));
    expect(result).not.toContain(leakedKey);
    expect(result.length).toBeLessThanOrEqual("Error: Invalid request. ".length + 400);
  });

  it.each([
    [409, "run_elsewhere", "Error: Conflict. The run cannot be reached at this moment. Try again in a second."],
    [503, "owner_unavailable", "Error: API request failed (503). The run could not be checked at this moment. Try again in a second."],
    [503, "run_state_unavailable", "Error: API request failed (503). The run could not be checked at this moment. Try again in a second."],
    [409, "another_code", "Error: Conflict. another_code"],
  ])("tells the caller to try again when the run is elsewhere: %i %s", (status, code, expected) => {
    expect(handleApiError(makeAxiosError(status, { error: code }))).toBe(expected);
  });

  it("a feature that is switched off does not read as a wrong ID", () => {
    expect(handleApiError(makeAxiosError(404, { code: "not_enabled" }))).toBe(
      "Error: Resource not found. This feature is not switched on for this organization or server.",
    );
  });

  it("a bare 404 keeps the advice", () => {
    expect(handleApiError(makeAxiosError(404, { title: "Not Found", status: 404 }))).toBe(
      "Error: Resource not found. Check the ID is correct.",
    );
  });

  it("scrubs presigned URLs, bearer tokens, and stack traces from fallback errors", () => {
    const presigned = "https://bucket.s3.amazonaws.com/path/file.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=secret999";
    const bearer = "Bearer fake_secret_token_abcdef123456";
    const err = new Error(`Upload failed at ${presigned} with ${bearer}\n    at sendMessage (/app/src/client.ts:42:11)`);
    const result = handleApiError(err);

    expect(result).not.toContain("X-Amz-Signature");
    expect(result).not.toContain("secret999");
    expect(result).not.toContain("fake_secret_token");
    expect(result).not.toContain("at sendMessage");
    expect(result).toContain("[REDACTED]");
  });

  it("caps long fallback error messages", () => {
    const result = handleApiError(new Error("z".repeat(1000)));
    expect(result.length).toBeLessThanOrEqual("Error: Unexpected error: ".length + 400);
    expect(result.endsWith("...")).toBe(true);
  });
});

describe("isRateLimited", () => {
  it("is true only for a 429 answer", () => {
    expect(isRateLimited(makeAxiosError(429))).toBe(true);
    expect(isRateLimited(makeAxiosError(503))).toBe(false);
    expect(isRateLimited(makeAxiosNetworkError("ECONNABORTED"))).toBe(false);
    expect(isRateLimited(new Error("429"))).toBe(false);
  });
});
