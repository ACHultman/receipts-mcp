// End-to-end check: start the built server as a child process and drive it
// over stdio with the SDK's MCP client, the way a real host would.
//
// The history is seeded straight into a throwaway SQLite file with backdated
// timestamps, because the server (correctly) refuses to log a prediction whose
// resolve-by date has already passed. Every claim below is invented. Everything
// after "live session" goes through the protocol, and what it prints is what
// the server actually returned.
//
//   npm run build && npm run e2e

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Ajv2020 } from "ajv/dist/2020.js";

import { Store } from "../dist/store.js";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "receipts-e2e-"));
const dbPath = join(dir, "ledger.db");

const DAY = 86_400_000;
const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const date = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysAgo = (n) => new Date(now.getTime() - n * DAY);
const inDays = (n) => date(new Date(now.getTime() + n * DAY));

// [who, probability, outcome, tag, claim]; outcome null leaves it open and overdue.
const HISTORY = [
  ["me", 0.9, "false", "estimates", "The billing migration is fully cut over by Thursday"],
  ["me", 0.9, "true", "estimates", "The search reindex finishes inside the maintenance window"],
  ["me", 0.9, "false", "estimates", "Upgrading the ORM takes one afternoon"],
  ["me", 0.9, "true", "estimates", "The API pagination change ships this sprint"],
  ["me", 0.9, "true", "estimates", "Code review on the auth PR is done by Wednesday"],
  ["me", 0.9, "false", "estimates", "The data backfill completes overnight without a retry"],
  ["me", 0.9, "true", "estimates", "The dashboard rewrite is demoable by Friday"],
  ["me", 0.9, "false", "estimates", "Moving CI to the new runners takes two days"],
  ["me", 0.9, "true", "estimates", "The rate limiter is behind a flag by end of week"],
  ["me", 0.9, "true", "estimates", "The feature flag cleanup lands before the freeze"],
  ["me", 0.7, "true", "debugging", "The checkout timeout is the connection pool, not the gateway"],
  ["me", 0.7, "false", "debugging", "The memory growth in the worker is the image cache"],
  ["me", 0.6, "true", "debugging", "The duplicate emails come from the retry wrapper"],
  ["me", 0.2, "false", "shipping", "Someone notices the Friday deploy before Monday"],
  ["me", 0.8, null, "estimates", "The mobile release is approved by the store within three days"],
  ["model", 0.8, "true", "debugging", "The flaky upload test is a race on the temp directory"],
  ["model", 0.8, "true", "debugging", "The 502s stop once the keep-alive timeout is raised"],
  ["model", 0.8, "false", "debugging", "The slow query is missing an index on created_at"],
  ["model", 0.8, "true", "debugging", "The build break is the lockfile, not the compiler upgrade"],
  ["model", 0.85, "true", "debugging", "The locale bug only reproduces with a non-UTC TZ"],
  ["model", 0.8, "true", "debugging", "Pinning the base image fixes the nightly failure"],
  ["model", 0.6, "true", "refactors", "The parser refactor needs no changes to callers"],
  ["model", 0.6, "false", "refactors", "The extracted module has no circular imports"],
  ["model", 0.65, "true", "refactors", "The type change compiles without touching tests"],
  ["model", 0.6, "false", "refactors", "Removing the legacy flag breaks nothing in staging"],
  ["model", 0.6, "true", "refactors", "The renamed column needs only one migration"],
  ["model", 0.7, null, "debugging", "The intermittent 401 is clock skew on one node"],
];

function seed() {
  const store = new Store(dbPath);
  HISTORY.forEach(([who, probability, outcome, tag, claim], i) => {
    const logged = daysAgo(60 - i * 2);
    const due = new Date(logged.getTime() + 5 * DAY);
    const saved = store.add({ claim, probability, who, resolveBy: date(due), tags: [tag] }, logged);
    if (outcome) store.resolve(saved.id, outcome, { now: new Date(due.getTime() + DAY) });
  });
  store.close();
}

async function connect(mode) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, RECEIPTS_DB: dbPath },
    stderr: "pipe",
  });
  const client = new Client(
    { name: "receipts-e2e", version: "0.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(transport);
  return client;
}

const rule = "-".repeat(72);
function show(label, body) {
  console.log(`\n> ${label}\n${body}`);
}
const textOf = (result) => result.content.map((c) => c.text).join("\n");

// A client that starts two sessions at once starts this server twice against
// a file that does not exist yet. Both must come up.
async function concurrentFirstRun() {
  const fresh = join(dir, "first-run.db");
  const open = () =>
    new Promise((resolve) => {
      execFile(process.execPath, [entry, "export"], { env: { ...process.env, RECEIPTS_DB: fresh } }, (error, _out, stderr) =>
        resolve(error ? stderr.trim() || String(error) : null),
      );
    });
  for (let round = 0; round < 5; round++) {
    rmSync(fresh, { force: true });
    const failures = (await Promise.all(Array.from({ length: 8 }, open))).filter(Boolean);
    assert.deepEqual(failures, [], "every process opening a brand new ledger at once should succeed");
  }
  console.log("8 processes opened a new ledger at the same moment, 5 times over, and none fell over");
}

async function main() {
  await concurrentFirstRun();
  seed();
  console.log(`seeded ${HISTORY.length} backdated predictions into a throwaway ledger`);
  console.log(`${rule}\nlive session over stdio\n${rule}`);

  const client = await connect({ pin: "2026-07-28" });

  // Every successful result is checked against the output schema the server
  // declared for that tool, nested fields included.
  const ajv = new Ajv2020({ allErrors: true });
  const validators = new Map();
  let checked = 0;
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    show(`${name} ${JSON.stringify(args)}`, `${result.isError ? "[isError] " : ""}${textOf(result)}`);
    if (!result.isError) {
      const validate = validators.get(name);
      assert.ok(validate(result.structuredContent), `${name} broke its output schema: ${ajv.errorsText(validate.errors)}`);
      checked += 1;
    }
    return result;
  };

  const info = client.getServerVersion();
  const { tools } = await client.listTools();
  const { prompts } = await client.listPrompts();
  const { resources } = await client.listResources();
  show(
    "server/discover, tools/list, prompts/list, resources/list",
    [
      `server: ${info.name} ${info.version}, protocol ${client.getNegotiatedProtocolVersion()}`,
      `tools: ${tools.map((t) => t.name).join(", ")}`,
      `prompts: ${prompts.map((p) => p.name).join(", ")}`,
      `resources: ${resources.map((r) => r.uri).join(", ")}`,
    ].join("\n"),
  );
  assert.equal(info.name, "receipts");
  assert.deepEqual(tools.map((t) => t.name), ["predict", "resolve", "list_predictions", "scorecard"]);
  assert.ok(tools.every((t) => t.outputSchema && t.annotations));
  for (const tool of tools) validators.set(tool.name, ajv.compile(tool.outputSchema));

  const certain = await call("predict", {
    claim: "This deploy cannot possibly break anything",
    probability: 1,
    resolve_by: inDays(1),
    who: "me",
  });
  assert.equal(certain.isError, true);

  const mine = await call("predict", {
    claim: "The queue consumer rewrite is merged by the resolve-by date",
    probability: 0.9,
    resolve_by: inDays(2),
    who: "me",
    tags: ["estimates"],
  });
  assert.equal(mine.structuredContent.prediction.status, "open");

  const models = await call("predict", {
    claim: "The failing integration test is caused by the stale fixture, not the new code",
    probability: 0.75,
    resolve_by: inDays(1),
    who: "model",
    tags: ["debugging"],
  });
  const modelId = models.structuredContent.prediction.id;

  const overdue = await call("list_predictions", { status: "overdue" });
  assert.equal(overdue.structuredContent.total, 2);
  const [first, second] = overdue.structuredContent.predictions;

  const open = await call("list_predictions", { who: "model" });
  assert.equal(open.structuredContent.total, 2);

  const prompt = await client.getPrompt({ name: "weekly-reckoning" });
  show("prompts/get weekly-reckoning", prompt.messages[0].content.text);
  assert.match(prompt.messages[0].content.text, /^Time to settle up/);

  const missed = await call("resolve", {
    id: first.id,
    outcome: "false",
    note: "Approved on day six. Metadata rejection.",
  });
  assert.equal(missed.structuredContent.brier, 0.64);
  await call("resolve", { id: second.id, outcome: "true", note: "NTP was off by 40s on one node." });
  await call("resolve", { id: modelId, outcome: "true" });
  const again = await call("resolve", { id: modelId, outcome: "false" });
  assert.equal(again.isError, true);

  const card = await call("scorecard");
  const [me, model] = card.structuredContent.cards;
  assert.equal(me.who, "me");
  assert.equal(me.resolved, 15);
  assert.equal(me.open, 1);
  assert.equal(model.resolved, 13);
  assert.ok(me.brier > 0 && me.brier < 1);
  assert.equal(me.buckets.find((b) => b.range === "90-100%").verdict, "overconfident");

  const tagged = await call("scorecard", { who: "me", tag: "debugging" });
  assert.equal(tagged.structuredContent.cards[0].enough_data, false);

  const ledger = await client.readResource({ uri: "receipts://ledger" });
  const exported = JSON.parse(ledger.contents[0].text);
  show("resources/read receipts://ledger", `${exported.predictions.length} predictions as JSON`);
  assert.equal(exported.predictions.length, HISTORY.length + 2);

  assert.ok(checked >= 9);
  console.log(`\n${checked} results checked against their declared output schemas`);

  await client.close();

  // Most hosts in the wild still open with the 2025 initialize handshake.
  // Same binary, same ledger, older protocol.
  const legacy = await connect("legacy");
  const legacyList = await legacy.callTool({ name: "list_predictions", arguments: { status: "all", limit: 1 } });
  show(
    "the same server over the 2025 handshake",
    `protocol ${legacy.getNegotiatedProtocolVersion()}\n${legacyList.structuredContent.summary}`,
  );
  assert.equal(legacy.getNegotiatedProtocolVersion(), "2025-11-25");
  assert.equal(legacyList.structuredContent.total, HISTORY.length + 2);
  await legacy.close();

  console.log(`\n${rule}\ne2e ok`);
}

try {
  await main();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
