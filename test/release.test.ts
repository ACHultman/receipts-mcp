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
});
