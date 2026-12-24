import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("package.json")) as { name: string; version: string; mcpName: string };
const lock = JSON.parse(read("package-lock.json")) as { name: string; version: string };
const registry = JSON.parse(read("server.json")) as {
  name: string;
  version: string;
  description: string;
  packages: Record<string, unknown>[];
};

describe("release metadata", () => {
  it("has one version, in package.json, the lockfile, server.json and the changelog", () => {
    expect(lock).toMatchObject({ name: manifest.name, version: manifest.version });
    expect(registry.version).toBe(manifest.version);
    expect(read("CHANGELOG.md")).toContain(`## [${manifest.version}]`);
  });

  it("uses the same registry name in package.json and server.json", () => {
    expect(registry.name).toBe(manifest.mcpName);
    // The registry rejects descriptions over 100 characters.
    expect(registry.description.length).toBeLessThanOrEqual(100);
  });

  it("points the registry at this version's bundle on its GitHub Release", () => {
    // The release workflow builds this file and attaches it, with its hash, to the release.
    expect(registry.packages).toEqual([
      {
        registryType: "mcpb",
        identifier: `https://github.com/ACHultman/receipts-mcp/releases/download/v${manifest.version}/${manifest.name}-${manifest.version}.mcpb`,
        version: manifest.version,
        transport: { type: "stdio" },
      },
    ]);
  });

  it("pins the same version in every install command in the README", () => {
    const pins = [...read("README.md").matchAll(/receipts-mcp#(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]*[0-9A-Za-z])?)/g)].map((m) => m[1]);
    expect(pins.length).toBeGreaterThan(0);
    expect(new Set(pins)).toEqual(new Set([`v${manifest.version}`]));
  });

  it("audits with the same mcp-pedant release and flags in CI and in `npm run pedant`", () => {
    // Dependabot moves the pin in the workflow. It cannot see the one in a script string.
    const ci = read(".github/workflows/ci.yml");
    const script = (JSON.parse(read("package.json")) as { scripts: { pedant: string } }).scripts.pedant;
    const inCi = /ACHultman\/mcp-pedant@[0-9a-f]{40} # (v\d+\.\d+\.\d+)\r?\n/.exec(ci)?.[1];
    const inScript = /ACHultman\/mcp-pedant#(v\d+\.\d+\.\d+) /.exec(script)?.[1];
    expect(inCi).toBeTruthy();
    expect(inScript).toBe(inCi);
    // The server has write tools, so both have to probe them.
    expect(ci).toMatch(/args: --probe-writes\r?\n/);
    expect(ci).toMatch(/fail-on: low\r?\n/);
    expect(script).toContain("--fail-on low --probe-writes");
  });
});

describe("scripts/validate-server-json.mjs", () => {
  const script = fileURLToPath(new URL("../scripts/validate-server-json.mjs", import.meta.url));
  const validate = (file: string) => spawnSync(process.execPath, [script, file], { encoding: "utf8" });

  it("accepts the committed server.json", () => {
    const result = validate(fileURLToPath(new URL("../server.json", import.meta.url)));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("refuses one the registry would, and says where", () => {
    const dir = mkdtempSync(join(tmpdir(), "receipts-server-json-"));
    try {
      const file = join(dir, "server.json");
      const broken = { ...(JSON.parse(read("server.json")) as Record<string, unknown>), name: "not a registry name", version: 1 };
      writeFileSync(file, JSON.stringify(broken));
      const result = validate(file);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/\/name must match pattern/);
      expect(result.stderr).toMatch(/\/version must be string/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
