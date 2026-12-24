import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BUSY, INTERNAL_ERROR, createServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { ERAS } from "./helpers.js";

interface Result {
  isError?: boolean;
  content: { type: string; text: string }[];
}

/** What a bug or a broken disk looks like from inside a handler. */
const RAW = "EACCES: permission denied, open '/Users/secret/ledger.db'";

const clock = new Date("2026-03-10T12:00:00");
const prediction = { claim: "It ships", probability: 0.8, resolve_by: "2026-03-13", who: "me" };

/**
 * Failures come in two kinds. The ones the ledger expects are sentences the
 * model can act on and must arrive word for word. Anything else goes to
 * stderr in full, and the model gets one fixed sentence with none of it.
 */
describe.each(ERAS)("failures over $era", ({ mode }) => {
  let client: Client;
  let handle: StdioServerHandle;
  let store: Store;
  let dir: string | undefined;

  async function start(use: Store): Promise<void> {
    store = use;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    handle = serveStdio(() => createServer({ store, version: "0.0.0-test", now: () => clock }), {
      transport: serverSide,
    });
    client = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode } });
    await client.connect(clientSide);
  }
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as Result;

  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
    await handle.close();
    store.close();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    dir = undefined;
  });

  it("keeps an unexpected exception's text away from the model, in every tool, and logs it to stderr", async () => {
    await start(new Store(":memory:"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = () => {
      throw new Error(RAW);
    };
    store.add = boom;
    store.resolve = boom;
    store.list = boom;
    store.all = boom;

    const calls: [string, Record<string, unknown>][] = [
      ["predict", prediction],
      ["resolve", { id: 1, outcome: "true" }],
      ["list_predictions", {}],
      ["scorecard", {}],
    ];
    for (const [name, args] of calls) {
      const result = await call(name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content, name).toEqual([{ type: "text", text: INTERNAL_ERROR }]);
      expect(JSON.stringify(result), name).not.toMatch(/EACCES|secret/);
    }
    expect(logged).toHaveBeenCalledTimes(calls.length);
    const [label, error] = logged.mock.calls[0] as [string, Error];
    expect(label).toBe("receipts: unexpected error:");
    expect(error.message).toBe(RAW);
  });

  it("does the same for the resource and the prompt, which fail as protocol errors", async () => {
    await start(new Store(":memory:"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = () => {
      throw new Error(RAW);
    };
    store.list = boom;
    store.all = boom;

    for (const request of [
      () => client.readResource({ uri: "receipts://ledger" }),
      () => client.getPrompt({ name: "weekly-reckoning" }),
    ]) {
      const error = await request().then(
        () => null,
        (caught: unknown) => caught as Error,
      );
      expect(error?.message).toContain(INTERNAL_ERROR);
      expect(error?.message).not.toMatch(/EACCES|secret/);
    }
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("still delivers the ledger's own messages word for word, and logs nothing", async () => {
    await start(new Store(":memory:"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await call("predict", prediction);
    await call("resolve", { id: 1, outcome: "true" });

    const cases: [string, Record<string, unknown>, string][] = [
      ["resolve", { id: 7, outcome: "true" }, "No prediction with id 7."],
      [
        "resolve",
        { id: 1, outcome: "false" },
        "#1 was already resolved true on 2026-03-10. Pass amend: true if that was a mistake.",
      ],
      [
        "predict",
        { ...prediction, tags: ["two words"] },
        'Tag "two words" won\'t work. Tags are short lowercase words: letters, digits, "-" or "_", e.g. "estimates".',
      ],
      [
        "predict",
        { ...prediction, resolve_by: "2026-02-30" },
        'resolve_by "2026-02-30" is not a calendar date. Use YYYY-MM-DD, e.g. 2026-03-10.',
      ],
    ];
    for (const [name, args, message] of cases) {
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: message }]);
    }
    expect(logged).not.toHaveBeenCalled();
  });

  it("says the ledger is busy, in words, when another process holds the write lock", async () => {
    dir = mkdtempSync(join(tmpdir(), "receipts-busy-"));
    const file = join(dir, "ledger.db");
    await start(new Store(file, { busyTimeoutMs: 50 }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const other = new DatabaseSync(file);
    try {
      other.exec("BEGIN IMMEDIATE");
      const result = await call("predict", prediction);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: BUSY }]);
      other.exec("ROLLBACK");
      expect((await call("predict", prediction)).isError).toBeUndefined();
    } finally {
      other.close();
    }
    expect(logged).not.toHaveBeenCalled();
  });
});
