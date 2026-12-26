import { describe, it, expect, vi } from "vitest";
import { createElnoraServer, RequestContext } from "../../src/server.js";
import { ALL_SCOPES } from "../../src/constants.js";
import type { ElnoraApiClient } from "../../src/services/elnora-api-client.js";

// The Knowledge Base folder read tools (roots/children/get/files) must call the
// closure-table controller paths, not the legacy project-scoped ones.

function makeServerWithSpyClient() {
  const client = {
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    del: vi.fn().mockResolvedValue({}),
  } as unknown as ElnoraApiClient;
  const ctx: RequestContext = { client, clientId: "test", scopes: ALL_SCOPES };
  const server = createElnoraServer(() => ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => unknown }> })._registeredTools;
  const invoke = (name: string, args: Record<string, unknown>) => tools[name].handler(args, {});
  return { client, invoke };
}

const FOLDER_ID = "d5c4b3a2-f6e5-4b7a-9d8c-1f0e2a3b4c5d";

describe("KB folder read tools", () => {
  it("elnora_folders_roots → GET /folders/roots", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_folders_roots", {});
    expect(client.get).toHaveBeenCalledWith("/folders/roots");
  });

  it("elnora_folders_children → GET /folders/{id}/children", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_folders_children", { folderId: FOLDER_ID });
    expect(client.get).toHaveBeenCalledWith(`/folders/${FOLDER_ID}/children`);
  });

  it("elnora_folders_get → GET /folders/{id}", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    await invoke("elnora_folders_get", { folderId: FOLDER_ID });
    expect(client.get).toHaveBeenCalledWith(`/folders/${FOLDER_ID}`);
  });

  it("elnora_folders_files → GET /folders/{id}/files with pagination and preserves empty items: []", async () => {
    const { client, invoke } = makeServerWithSpyClient();
    vi.mocked(client.get).mockResolvedValueOnce({
      items: [],
      page: 1,
      pageSize: 25,
      totalCount: 0,
      totalPages: 0,
      hasNextPage: false,
    });
    const res = (await invoke("elnora_folders_files", { folderId: FOLDER_ID, page: 1, pageSize: 25 })) as {
      content: { text: string }[];
    };
    expect(client.get).toHaveBeenCalledWith(`/folders/${FOLDER_ID}/files`, { page: 1, pageSize: 25 });
    expect(JSON.parse(res.content[0].text)).toEqual({
      items: [],
      page: 1,
      pageSize: 25,
      totalCount: 0,
      totalPages: 0,
      hasNextPage: false,
    });
  });
});

describe("elnora_folders_tree", () => {
  type Folder = { id: string; name: string; kind: string };
  type Node = Folder & { children?: Node[]; childrenNotLoaded?: boolean; error?: string };
  type Tree = { id?: string; roots: Node[]; children: Node[]; truncated: boolean; depthLimited: boolean; rateLimited?: boolean };

  const folder = (id: string): Folder => ({ id, name: `Folder ${id}`, kind: "folder" });
  const folders = (parent: string, count: number) => Array.from({ length: count }, (_, i) => folder(`${parent}-${i + 1}`));

  function httpError(status: number) {
    return Object.assign(new Error(`Request failed with status code ${status}`), {
      isAxiosError: true,
      response: { status, data: { message: `reason ${status}` } },
    });
  }

  function timeoutError() {
    return Object.assign(new Error("timeout of 30000ms exceeded"), { isAxiosError: true, code: "ECONNABORTED" });
  }

  /** `children` answers for one folder id: its child folders, or an error to throw. */
  async function readTree(
    children: (id: string) => Folder[] | Error,
    args: { maxDepth: number; rootFolderId?: string },
    roots: Folder[] | Error = [folder("a"), folder("b")],
  ) {
    const { client, invoke } = makeServerWithSpyClient();
    const stopOnRateLimit = vi.fn();
    Object.assign(client, { stopOnRateLimit });
    let inFlight = 0;
    let maxInFlight = 0;
    const answer = (path: string) => {
      if (path === "/folders/roots") return roots;
      const id = path.split("/")[2];
      return path.endsWith("/children") ? children(id) : folder(id);
    };
    const get = vi.mocked(client.get).mockImplementation(async (path: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      const result = answer(path);
      if (result instanceof Error) throw result;
      return result as never;
    });

    const result = (await invoke("elnora_folders_tree", args)) as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0].text;
    const callsWhenAnswered = get.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(get).toHaveBeenCalledTimes(callsWhenAnswered);
    return { stopOnRateLimit, isError: result.isError, text, tree: (result.isError ? {} : JSON.parse(text)) as Tree, get, maxInFlight };
  }

  it("marks folders below the depth limit", async () => {
    const { tree } = await readTree((id) => folders(id, 1), { maxDepth: 1 });

    expect(tree).toEqual({
      roots: ["a", "b"].map((id) => ({ ...folder(id), children: [{ ...folder(`${id}-1`), childrenNotLoaded: true }] })),
      depthLimited: true,
      truncated: false,
    });
  });

  it("a tree that was read to the end has no marks", async () => {
    const { tree } = await readTree((id) => (id.length === 1 ? folders(id, 1) : []), { maxDepth: 3 });

    expect(tree).toEqual({
      roots: ["a", "b"].map((id) => ({ ...folder(id), children: [folder(`${id}-1`)] })),
      depthLimited: false,
      truncated: false,
    });
  });

  it("starts from one folder", async () => {
    const { tree, get } = await readTree((id) => (id === FOLDER_ID ? folders("c", 2) : []), { maxDepth: 2, rootFolderId: FOLDER_ID });

    expect(get).not.toHaveBeenCalledWith("/folders/roots");
    expect(tree).toEqual({ ...folder(FOLDER_ID), children: folders("c", 2), depthLimited: false, truncated: false });
  });

  it.each([404, 500])("one unreadable folder does not fail the tree (%i)", async (status) => {
    const { isError, tree } = await readTree(
      (id) => (id === "a" ? httpError(status) : id === "b" ? folders(id, 1) : []),
      { maxDepth: 3 },
    );

    expect(isError).toBeUndefined();
    expect(tree.roots).toEqual([
      { ...folder("a"), childrenNotLoaded: true, error: expect.stringContaining(`reason ${status}`) },
      { ...folder("b"), children: [folder("b-1")] },
    ]);
    expect(tree.truncated).toBe(false);
  });

  it("never has more than 6 calls in flight", async () => {
    const { maxInFlight, tree } = await readTree((id) => (id.split("-").length < 3 ? folders(id, 4) : []), { maxDepth: 3 }, folders("r", 8));

    expect(maxInFlight).toBe(6);
    expect(tree.roots.every((r) => r.children?.length === 4)).toBe(true);
  });

  it("returns a partial tree on 429", async () => {
    const { isError, tree, get, stopOnRateLimit } = await readTree((id) => (id === "r-1" ? httpError(429) : []), { maxDepth: 3 }, folders("r", 20));

    expect(isError).toBeUndefined();
    expect(stopOnRateLimit).toHaveBeenCalled();
    expect(tree).toMatchObject({ truncated: true, rateLimited: true });
    expect(tree.roots).toHaveLength(20);
    expect(tree.roots[0].childrenNotLoaded).toBe(true);
    expect(tree.roots[19].childrenNotLoaded).toBe(true);
    expect(get.mock.calls.length).toBeLessThanOrEqual(1 + 6 + 5);
  });

  it("returns a partial tree when a folder does not answer", async () => {
    const { isError, tree, get } = await readTree((id) => (id === "r-1" ? timeoutError() : []), { maxDepth: 3 }, folders("r", 20));

    expect(isError).toBeUndefined();
    expect(tree.truncated).toBe(true);
    expect(tree).not.toHaveProperty("rateLimited");
    expect(tree.roots[0]).toMatchObject({ childrenNotLoaded: true, error: expect.stringContaining("timed out") });
    expect(tree.roots[19].childrenNotLoaded).toBe(true);
    expect(get.mock.calls.length).toBeLessThanOrEqual(1 + 6 + 5);
  });

  it("stops at 200 folders and says truncated", async () => {
    const { tree } = await readTree((id) => folders(id, 30), { maxDepth: 6 }, folders("r", 10));

    const count = (nodes: Node[]): number => nodes.reduce((sum, n) => sum + 1 + count(n.children ?? []), 0);
    expect(count(tree.roots)).toBe(200);
    expect(tree.truncated).toBe(true);
    expect(tree.roots.at(-1)?.childrenNotLoaded).toBe(true);
  });

  it("a 401 for one folder fails the call and stops the walk", async () => {
    const { isError, text } = await readTree((id) => (id === "r-1" ? httpError(401) : []), { maxDepth: 3 }, folders("r", 20));

    expect(isError).toBe(true);
    expect(text).toContain("Authentication failed");
  });

  it("an error on the starting point fails the call", async () => {
    const onRoots = await readTree(() => [], { maxDepth: 3 }, httpError(429));
    const onRoot = await readTree(() => httpError(404), { maxDepth: 3, rootFolderId: FOLDER_ID });

    expect(onRoots).toMatchObject({ isError: true, text: expect.stringContaining("Rate limit exceeded") });
    expect(onRoot).toMatchObject({ isError: true, text: expect.stringContaining("reason 404") });
  });
});
