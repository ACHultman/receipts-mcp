import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("package.json")) as { version: string; mcpName: string };
const registry = JSON.parse(read("server.json")) as { name: string; version: string; description: string };

describe("release metadata", () => {
  it("has one version, in package.json, server.json and the changelog", () => {
    expect(registry.version).toBe(manifest.version);
    expect(read("CHANGELOG.md")).toContain(`## [${manifest.version}]`);
  });

  it("uses the same registry name in package.json and server.json", () => {
    expect(registry.name).toBe(manifest.mcpName);
    // The registry rejects descriptions over 100 characters.
    expect(registry.description.length).toBeLessThanOrEqual(100);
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
    const inCi = /ACHultman\/mcp-pedant@[0-9a-f]{40} # (v\d+\.\d+\.\d+)\n/.exec(ci)?.[1];
    const inScript = /ACHultman\/mcp-pedant#(v\d+\.\d+\.\d+) /.exec(script)?.[1];
    expect(inCi).toBeTruthy();
    expect(inScript).toBe(inCi);
    // The server has write tools, so both have to probe them.
    expect(ci).toMatch(/args: --probe-writes\n/);
    expect(ci).toMatch(/fail-on: low\n/);
    expect(script).toContain("--fail-on low --probe-writes");
  });
});
