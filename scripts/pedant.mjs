#!/usr/bin/env node
// Runs the mcp-pedant audit against the built server with a throwaway ledger.
//
//   npm run pedant
//
// mcp-pedant hands the server PATH, HOME and little else, so without this the
// audited server would open the default ledger: yours. The audit only calls
// the read-only tools and sends the others arguments they reject, but it has
// no business near a real ledger. The reviewer's version and flags are the
// arguments, and they live in package.json where a test compares them to CI.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const [spec, ...flags] = process.argv.slice(2);
if (!spec) {
  console.error("usage: node scripts/pedant.mjs <mcp-pedant package spec> [mcp-pedant flags]");
  process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), "receipts-pedant-"));
try {
  const result = spawnSync(
    "npx",
    ["-y", "--allow-git=root", spec, ...flags, "--env", `RECEIPTS_DB=${join(scratch, "ledger.db")}`, "--", "node", "dist/index.js"],
    // npx is a .cmd file on Windows, which needs a shell to start.
    { cwd: root, stdio: "inherit", shell: process.platform === "win32" },
  );
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
