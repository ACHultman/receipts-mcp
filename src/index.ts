#!/usr/bin/env node
import { readFileSync } from "node:fs";

import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { createServer, exportLedger } from "./server.js";
import { Store, defaultDbPath } from "./store.js";

const HELP = `receipts-mcp: a prediction ledger for you and your AI.

Usage:
  receipts-mcp           Run the MCP server on stdio (what your client calls)
  receipts-mcp path      Print where the ledger lives
  receipts-mcp export    Print the whole ledger as JSON
  receipts-mcp --version

The ledger is a SQLite file at $RECEIPTS_DB, or else
$XDG_DATA_HOME/receipts/ledger.db (~/.local/share by default).
Nothing leaves this machine.`;

function version(): string {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return manifest.version;
}

function main(): void {
  const command = process.argv[2];
  const path = defaultDbPath();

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
  serveStdio(() => createServer({ store, version: release }), {
    onerror: (error) => {
      console.error(`receipts: ${error.message}`);
    },
  });
  // stdout belongs to the protocol; anything for humans goes to stderr.
  console.error(`receipts: ledger at ${path}`);
}

try {
  main();
} catch (error) {
  console.error(`receipts: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
