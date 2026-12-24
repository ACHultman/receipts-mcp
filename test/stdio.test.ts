import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ERAS } from "./helpers.js";

/**
 * The compiled server as a real child process, the way a client starts it.
 * test/build.ts has already compiled it. Everything a host depends on and an
 * in-memory test cannot see is here: the shebang file, the arguments, what
 * goes to stdout, and how the process ends.
 */
const BIN = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

interface Result {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

let dir: string;
let db: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "receipts-stdio-"));
  db = join(dir, "ledger.db");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...(process.env as Record<string, string>),
  RECEIPTS_DB: db,
  ...extra,
});
/**
 * Node 22 still marks node:sqlite experimental and says so on stderr once the
 * module is loaded. That is Node talking, not the server, so it is cut here
 * to keep the assertions about what the server itself prints exact.
 */
const withoutNodeWarnings = (stderr: string): string =>
  stderr
    .split("\n")
    .filter((line) => !/^\(node:\d+\) ExperimentalWarning: SQLite/.test(line) && !line.startsWith("(Use `node --trace-warnings"))
    .join("\n");
const run = (args: string[], extra: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: env(extra), cwd: dir });
  return { status: result.status, stdout: result.stdout, stderr: withoutNodeWarnings(result.stderr) };
};

async function connect(mode: (typeof ERAS)[number]["mode"]): Promise<Client> {
  const client = new Client({ name: "stdio-test", version: "0" }, { versionNegotiation: { mode } });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [BIN], env: env(), stderr: "ignore" }),
  );
  return client;
}

const tomorrow = (): string => {
  const d = new Date(Date.now() + 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

describe("the command line", () => {
  it("prints its version and exits", () => {
    expect(run(["--version"])).toMatchObject({ status: 0, stdout: `${version}\n`, stderr: "" });
  });

  it("prints help that names its environment variable", () => {
    const help = run(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("RECEIPTS_DB");
  });

  it("prints where the ledger lives, and the ledger itself", () => {
    expect(run(["path"])).toMatchObject({ status: 0, stdout: `${db}\n` });
    const exported = run(["export"]);
    expect(exported.status).toBe(0);
    expect(JSON.parse(exported.stdout)).toMatchObject({ predictions: [] });
  });

  it("refuses a command it does not know instead of sitting on stdin", () => {
    const result = run(["--verison"]);
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr).toMatch(/Unknown command "--verison"/);
    expect(result.stderr).toMatch(/Usage:/);
  });
});

describe("arguments nothing asked for", () => {
  it.each([
    [["path", "--json"], "--json"],
    [["export", "out.json"], "out.json"],
    [["--version", "--verbose"], "--verbose"],
    [["--help", "export"], "export"],
  ])("%j exits 2 with usage instead of ignoring the extra one", (args, unexpected) => {
    const result = run(args);
    expect(result).toMatchObject({ status: 2, stdout: "" });
    expect(result.stderr).toContain(`Unexpected argument "${unexpected}".`);
    expect(result.stderr).toMatch(/Usage:/);
  });
});

describe("a relative RECEIPTS_DB", () => {
  it.each([[[]], [["path"]], [["export"]]])("is refused at startup, in words, for arguments %j", (args) => {
    const result = run(args, { RECEIPTS_DB: "ledger.db" });
    expect(result).toMatchObject({ status: 1, stdout: "" });
    expect(result.stderr).toBe(
      'receipts: RECEIPTS_DB is "ledger.db". It has to be an absolute path, or start with ~/. A relative path would depend on the directory the client started the server in.\n',
    );
    // Nothing was created in the working directory.
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not stop --help or --version from answering", () => {
    expect(run(["--version"], { RECEIPTS_DB: "ledger.db" })).toMatchObject({ status: 0, stdout: `${version}\n` });
    expect(run(["--help"], { RECEIPTS_DB: "ledger.db" }).status).toBe(0);
  });

  it("is documented in --help", () => {
    expect(run(["--help"]).stdout).toMatch(/absolute path, or start with ~\//);
  });
});

describe.each(ERAS)("the built server over stdio, $era", ({ mode, negotiated }) => {
  it("serves the same session a host would have", async () => {
    const client = await connect(mode);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(negotiated);
      expect(client.getServerVersion()).toMatchObject({ name: "receipts", version });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        "predict",
        "resolve",
        "list_predictions",
        "scorecard",
      ]);

      const made = (await client.callTool({
        name: "predict",
        arguments: { claim: "Over a real pipe", probability: 0.7, resolve_by: tomorrow(), who: "me" },
      })) as Result;
      expect(made.isError).toBeUndefined();
      expect(made.structuredContent).toMatchObject({ prediction: { id: 1, claim: "Over a real pipe" } });

      const refused = (await client.callTool({ name: "resolve", arguments: { id: 99, outcome: "true" } })) as Result;
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toBe("No prediction with id 99.");
    } finally {
      await client.close();
    }
  });
});

describe("the process", () => {
  it("writes only protocol messages to stdout, and exits when stdin closes", async () => {
    const child = spawn(process.execPath, [BIN], { env: env(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));

    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
    };
    child.stdin.write(`${JSON.stringify(request)}\n`);
    await once(child.stdout, "data");
    // Closing stdin is the transport's shutdown signal. No kill, no timeout.
    child.stdin.end();
    const [code] = (await once(child, "exit")) as [number | null];

    expect(code).toBe(0);
    const lines = stdout.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const text of lines) expect(JSON.parse(text)).toMatchObject({ jsonrpc: "2.0" });
    expect(stderr).toContain(`receipts: ledger at ${db}`);
  });

  // Windows has no signals to deliver: kill() there ends the process outright.
  it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGINT"] as const)(
    "closes the ledger and exits 0 on %s instead of dying mid-flight",
    async (signal) => {
      const child = spawn(process.execPath, [BIN], { env: env(), stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
        })}\n`,
      );
      await once(child.stdout, "data");
      child.kill(signal);
      const [code, killedBy] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
      // An unhandled signal reports code null and the signal's name.
      expect({ code, killedBy }).toEqual({ code: 0, killedBy: null });
      expect(stderr).toContain(`receipts: ledger closed on ${signal}`);
    },
  );
});
