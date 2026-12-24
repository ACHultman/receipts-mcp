#!/usr/bin/env node
import { readFileSync, writeSync } from "node:fs";

import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { createServer, exportLedger } from "./server.js";
import { Store, defaultDbPath } from "./store.js";

const HELP = `receipts-mcp: a prediction ledger for you and your AI.

Usage:
  receipts-mcp           Run the MCP server on stdio (what your client calls)
  receipts-mcp path      Print where the ledger lives
  receipts-mcp export    Print the whole ledger as JSON
  receipts-mcp --version

Environment:
  RECEIPTS_DB   The ledger, a SQLite file.
                It has to be an absolute path, or start with ~/.
                A relative path is refused at startup: it would depend on
                the directory the client started the server in.
                Default: $XDG_DATA_HOME/receipts/ledger.db, which is
                ~/.local/share/receipts/ledger.db unless XDG_DATA_HOME is set
                to an absolute path (%LOCALAPPDATA%\\receipts\\ledger.db on Windows).

Nothing leaves this machine.`;

function version(): string {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return manifest.version;
}

function main(): void {
  const [command, ...extra] = process.argv.slice(2);

  // No command takes an argument. Ignoring one would run something other
  // than what was typed: "receipts-mcp export --since 2026" printing everything.
  if (extra.length > 0) {
    console.error(`Unexpected argument ${JSON.stringify(extra[0])}.\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  // Answered before the environment is read, so a bad RECEIPTS_DB cannot
  // stop the two commands someone reaches for when something is wrong.
  switch (command) {
    case "-h":
    case "--help":
    case "help":
      console.log(HELP);
      return;
    case "-v":
    case "--version":
      console.log(version());
      return;
  }

  // Throws, with a sentence, if RECEIPTS_DB is a relative path.
  const path = defaultDbPath();

  switch (command) {
    case "path":
      console.log(path);
      return;
    case "export": {
      const store = new Store(path);
      console.log(exportLedger(store, new Date()));
      store.close();
      return;
    }
    case undefined:
      break;
    default:
      console.error(`Unknown command "${command}".\n\n${HELP}`);
      process.exitCode = 2;
      return;
  }

  const store = new Store(path);
  const release = version();
  // serveStdio reads the client's opening message and serves whichever
  // protocol era it speaks: the 2025 initialize handshake or 2026-07-28.
  // It also closes when stdin does, which is how a client says goodbye.
  const handle = serveStdio(() => createServer({ store, version: release }), {
    onerror: (error) => {
      console.error(`receipts: ${error.message}`);
    },
  });
  // stdout belongs to the protocol; anything for humans goes to stderr.
  console.error(`receipts: ledger at ${path}`);

  // However the process ends, the ledger is closed first, so SQLite gives up
  // its lock on the file itself instead of leaving that to the OS.
  process.once("exit", () => {
    store.close();
  });
  // Without a handler, SIGINT and SIGTERM kill the process where it stands
  // and the "exit" event above never fires. Handlers run between calls, never
  // inside one: every write is a synchronous transaction.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void handle
        .close()
        .catch(() => undefined)
        .finally(() => {
          store.close();
          try {
            // Synchronous, so the line is out before the process is.
            writeSync(2, `receipts: ledger closed on ${signal}\n`);
          } catch {
            // Nobody is reading stderr. That is fine.
          }
          process.exit(0);
        });
    });
  }
}

try {
  main();
} catch (error) {
  console.error(`receipts: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
