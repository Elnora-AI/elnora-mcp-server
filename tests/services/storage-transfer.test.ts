import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { platformGet, storageGet, storagePut } = vi.hoisted(() => ({
  platformGet: vi.fn(),
  storageGet: vi.fn(),
  storagePut: vi.fn(),
}));

// `create` is the client that carries the credential; `get` and `put` on axios itself carry none.
vi.mock("axios", () => ({
  default: {
    create: vi.fn(() => ({ get: platformGet })),
    get: storageGet,
    put: storagePut,
    isAxiosError: (error: unknown) => (error as { isAxiosError?: boolean } | null)?.isAxiosError === true,
  },
}));

import { ElnoraApiClient } from "../../src/services/elnora-api-client.js";
import { handleApiError } from "../../src/services/error-handler.js";

const LINK = "https://files.s3.amazonaws.com/report.csv?X-Amz-Signature=made-up-signature";
const REDIRECT_PATH = "/organizations/org-1/exports/job-1/download";

const makeClient = () => new ElnoraApiClient({ apiUrl: "https://platform.elnora.ai/api/v1" }, { apiKey: "made-up-key" });

const streamResponse = (body: string, headers: Record<string, string> = {}) => ({
  status: 200,
  headers: { "content-type": "text/csv", ...headers },
  data: Readable.from([Buffer.from(body)]),
});

const redirectTo = (location: string) => ({ status: 302, headers: { location }, data: Readable.from([]) });

const axiosError = (message: string, response?: { status: number; headers?: Record<string, string>; data: unknown }) =>
  Object.assign(new Error(message), {
    isAxiosError: true,
    ...(response ? { response: { headers: {}, ...response } } : {}),
  });

/** Both ways to read bytes from storage: a link the caller holds, and a link the platform redirects to. */
const downloads = [
  { name: "getPresignedBytes", run: (link: string, maxBytes?: number) => makeClient().getPresignedBytes(link, maxBytes) },
  {
    name: "the redirect download",
    run: (link: string, maxBytes?: number) => {
      platformGet.mockResolvedValueOnce(redirectTo(link));
      return makeClient().getBytesFollowingTrustedStorageRedirect(REDIRECT_PATH, undefined, maxBytes);
    },
  },
];

describe("storage transfers", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(downloads)("$name returns the bytes and the headers", async ({ run }) => {
    storageGet.mockResolvedValueOnce(streamResponse("a,b\n1,2\n", { ETag: "tag" }));

    const result = await run(LINK);

    expect(result.data.toString("utf8")).toBe("a,b\n1,2\n");
    expect(result).toMatchObject({ contentType: "text/csv", sizeBytes: 8, exceededLimit: false, headers: { etag: "tag" } });
    expect(storageGet).toHaveBeenCalledWith(LINK, expect.objectContaining({ maxRedirects: 0, responseType: "stream" }));
  });

  it.each(downloads)("$name refuses an untrusted storage host", async ({ run }) => {
    for (const link of [
      "https://files.example.com/x",
      "http://files.s3.amazonaws.com/x",
      "https://user:pass@files.s3.amazonaws.com/x",
      "https://amazonaws.com.example.com/x",
    ]) {
      await expect(run(link)).rejects.toThrow(/storage/i);
    }
    expect(storageGet).not.toHaveBeenCalled();
  });

  it("putPresignedBytes refuses an untrusted storage host", async () => {
    await expect(makeClient().putPresignedBytes("https://files.example.com/x", Buffer.from("x"), "text/plain")).rejects.toThrow(
      "untrusted storage host",
    );
    expect(storagePut).not.toHaveBeenCalled();
  });

  it.each(downloads)("$name sends no Authorization and no X-API-Key to storage", async ({ run }) => {
    storageGet.mockResolvedValueOnce(streamResponse("x"));

    await run(LINK);

    expect(storageGet.mock.calls[0][1].headers).toEqual({ Accept: "*/*" });
    expect(platformGet).not.toHaveBeenCalledWith(LINK, expect.anything());
  });

  it("putPresignedBytes sends no Authorization and no X-API-Key to storage", async () => {
    storagePut.mockResolvedValueOnce({ status: 200 });

    await makeClient().putPresignedBytes(LINK, Buffer.from("x"), "text/plain");

    expect(storagePut.mock.calls[0][2].headers).toEqual({ "Content-Type": "text/plain" });
  });

  it.each(downloads)("$name stops at the cap with and without Content-Length", async ({ run }) => {
    const declared = streamResponse("0123456789", { "content-length": "10" });
    storageGet.mockResolvedValueOnce(declared);
    expect(await run(LINK, 4)).toMatchObject({ exceededLimit: true, sizeBytes: 10, data: Buffer.alloc(0) });
    expect(declared.data.destroyed).toBe(true);

    const undeclared = streamResponse("0123456789");
    storageGet.mockResolvedValueOnce(undeclared);
    expect(await run(LINK, 4)).toMatchObject({ exceededLimit: true, data: Buffer.alloc(0) });
    expect(undeclared.data.destroyed).toBe(true);
  });

  it.each(downloads)("$name: an error message does not contain the link", async ({ run }) => {
    const refused = Readable.from([Buffer.from("<Error/>")]);
    storageGet.mockRejectedValueOnce(axiosError(`GET ${LINK} failed`, { status: 403, data: refused }));
    await expect(run(LINK)).rejects.toThrow(/^Storage download failed with HTTP 403$/);
    expect(refused.destroyed).toBe(true);

    storageGet.mockRejectedValueOnce(axiosError(`connect failed for ${LINK}`));
    await expect(run(LINK)).rejects.toThrow(/^Storage download failed$/);

    const broken = new Readable({ read() { this.destroy(new Error(`aborted ${LINK}`)); } });
    storageGet.mockResolvedValueOnce({ status: 200, headers: {}, data: broken });
    await expect(run(LINK)).rejects.toThrow(/^Storage download failed$/);
  });
});

describe("a refused download", () => {
  const platformDownloads = [
    { name: "getBytes", run: () => makeClient().getBytes("/files/file-1/download") },
    { name: "the redirect download", run: () => makeClient().getBytesFollowingTrustedStorageRedirect(REDIRECT_PATH) },
  ];

  beforeEach(() => {
    vi.resetAllMocks();
  });

  async function refusal(run: () => Promise<unknown>, status: number, data: unknown): Promise<string> {
    platformGet.mockRejectedValueOnce(axiosError(`Request failed with status code ${status}`, { status, data }));
    return run().then(
      () => "no error",
      (error: unknown) => handleApiError(error),
    );
  }

  it.each(platformDownloads)("$name keeps the platform's reason", async ({ run }) => {
    const body = Readable.from([Buffer.from('{"message":"File is '), Buffer.from('archived"}')]);
    expect(await refusal(run, 404, body)).toBe("Error: Resource not found. File is archived");
  });

  it.each(platformDownloads)("$name keeps a plain-text reason", async ({ run }) => {
    expect(await refusal(run, 400, Readable.from([Buffer.from("No active organization.")]))).toBe(
      "Error: Invalid request. No active organization.",
    );
  });

  it.each(platformDownloads)("$name reports the status when the reason cannot be read", async ({ run }) => {
    const broken = new Readable({ read() { this.destroy(new Error("aborted")); } });
    expect(await refusal(run, 404, broken)).toBe("Error: Resource not found. Check the ID is correct.");
    const huge = Readable.from([Buffer.alloc(17 * 1024, "x")]);
    expect(await refusal(run, 404, huge)).toBe("Error: Resource not found. Check the ID is correct.");
  });
});
