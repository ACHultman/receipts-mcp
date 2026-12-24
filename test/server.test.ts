import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LEDGER_URI, createServer } from "../src/server.js";
import { Store } from "../src/store.js";
import { ERAS } from "./helpers.js";

interface Result {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

/**
 * The SDK client defaults to the 2025 handshake, so every test here runs
 * twice: once pinned to 2026-07-28 and once over the legacy handshake.
 */
describe.each(ERAS)("the server over $era", ({ mode, negotiated }) => {
  let store: Store;
  let client: Client;
  let clock: Date;
  let handle: StdioServerHandle;

  /** Local noon, so the calendar date is the same in every time zone CI might use. */
  const day = (date: string) => new Date(`${date}T12:00:00`);

  beforeEach(async () => {
    store = new Store(":memory:");
    clock = day("2026-03-10");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    // Through serveStdio, the entry the real binary uses, so the era decision is under test too.
    handle = serveStdio(() => createServer({ store, version: "0.0.0-test", now: () => clock }), {
      transport: serverSide,
    });
    client = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode } });
    await client.connect(clientSide);
  });

  afterEach(async () => {
    await client.close();
    await handle.close();
    store.close();
  });

  async function call(name: string, args: Record<string, unknown> = {}): Promise<Result> {
    return (await client.callTool({ name, arguments: args })) as Result;
  }
  const text = (result: Result) => result.content.map((c) => c.text).join("\n");

  const predict = (overrides: Record<string, unknown> = {}) =>
    call("predict", {
      claim: "The migration is done by Friday",
      probability: 0.9,
      resolve_by: "2026-03-13",
      who: "me",
      ...overrides,
    });

  /** Log and immediately resolve `n` predictions at one probability. */
  async function settle(n: number, probability: number, outcome: string, extra: Record<string, unknown> = {}) {
    for (let i = 0; i < n; i++) {
      const made = await predict({ probability, resolve_by: "2026-03-10", ...extra });
      const id = (made.structuredContent?.prediction as { id: number }).id;
      await call("resolve", { id, outcome });
    }
  }

  describe("handshake", () => {
    it("introduces itself and explains when to be used", () => {
      expect(client.getNegotiatedProtocolVersion()).toBe(negotiated);
      expect(client.getServerVersion()).toMatchObject({ name: "receipts", version: "0.0.0-test" });
      expect(client.getInstructions()).toMatch(/prediction ledger/);
      expect(client.getServerCapabilities()).toMatchObject({ tools: {}, prompts: {}, resources: {} });
    });

    it("lists four tools with schemas and honest annotations", async () => {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["predict", "resolve", "list_predictions", "scorecard"]);
      for (const tool of tools) {
        expect(tool.title).toBeTruthy();
        expect(tool.description?.length).toBeGreaterThan(80);
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.outputSchema?.type).toBe("object");
        expect(tool.annotations?.openWorldHint).toBe(false);
      }
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      expect(byName.predict?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      expect(byName.resolve?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      expect(byName.list_predictions?.annotations?.readOnlyHint).toBe(true);
      expect(byName.scorecard?.annotations?.readOnlyHint).toBe(true);
      expect(byName.predict?.inputSchema.required).toEqual(["claim", "probability", "resolve_by", "who"]);
    });

    it("declares in the schema every limit the handlers enforce", async () => {
      const { tools } = await client.listTools();
      const props = (name: string) =>
        tools.find((t) => t.name === name)?.inputSchema.properties as Record<string, Record<string, unknown>>;
      expect(props("predict").claim).toMatchObject({ minLength: 1, maxLength: 500 });
      expect(props("predict").probability).toMatchObject({ exclusiveMinimum: 0, exclusiveMaximum: 1 });
      expect(props("predict").tags).toMatchObject({ maxItems: 8, items: { maxLength: 64 } });
      expect(props("resolve").note).toMatchObject({ maxLength: 1000 });
      expect(props("list_predictions").tag).toMatchObject({ maxLength: 64 });
      expect(props("scorecard").tag).toMatchObject({ maxLength: 64 });
      for (const tool of tools) expect(tool.inputSchema.additionalProperties).toBe(false);
    });
  });

  describe("predict", () => {
    it("logs a prediction and says so in one line", async () => {
      const result = await predict({ tags: ["Estimates", "#billing"] });
      expect(result.isError).toBeFalsy();
      expect(text(result)).toBe(
        'Logged #1 for you: 90% that "The migration is done by Friday". Due 2026-03-13.',
      );
      expect(result.structuredContent?.prediction).toMatchObject({
        id: 1,
        probability: 0.9,
        who: "me",
        resolve_by: "2026-03-13",
        tags: ["billing", "estimates"],
        status: "open",
        days_overdue: null,
        outcome: null,
      });
    });

    it("attributes the model's predictions to the model", async () => {
      const result = await predict({ who: "model", probability: 0.625 });
      expect(text(result)).toMatch(/^Logged #1 for the model: 62\.5% that/);
    });

    it.each([
      [1, /Certainty isn't a forecast; 0\.99 at least admits you could be wrong/],
      [0, /Certainty isn't a forecast; 0\.01 at least admits you could be wrong/],
    ])("declines a probability of %s, politely", async (probability, message) => {
      const result = await predict({ probability });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(message);
      expect(store.all()).toEqual([]);
    });

    it.each([90, -0.1, 1.5])("explains the scale when given %s", async (probability) => {
      const result = await predict({ probability });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/between 0 and 1, so 90% is 0\.9/);
    });

    it.each(["next friday", "2026-02-30", "03/13/2026", "2026-3-13"])(
      "rejects %s as a date and shows the format",
      async (resolve_by) => {
        const result = await predict({ resolve_by });
        expect(result.isError).toBe(true);
        expect(text(result)).toMatch(/not a calendar date. Use YYYY-MM-DD, e\.g\. 2026-03-10/);
      },
    );

    it("will not backdate", async () => {
      const result = await predict({ resolve_by: "2026-03-09" });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/in the past \(today is 2026-03-10\)\. A prediction logged after the fact is a memory\./);
      expect((await predict({ resolve_by: "2026-03-10" })).isError).toBeFalsy();
    });

    it("rejects empty and rambling claims, bad tags, and bad who", async () => {
      expect(text(await predict({ claim: "   " }))).toMatch(/claim is empty/);
      expect(text(await predict({ claim: "" }))).toMatch(/claim is empty/);
      expect(text(await predict({ claim: "x".repeat(501) }))).toMatch(
        /The claim is 501 characters; the limit is 500\. One sentence is plenty\./,
      );
      expect(text(await predict({ tags: ["x".repeat(65)] }))).toMatch(/A tag is at most 32 characters/);
      expect(text(await predict({ tags: ["x".repeat(33)] }))).toMatch(/won't work/);
      expect(text(await predict({ tags: ["has space"] }))).toMatch(/Tag "has space" won't work/);
      expect(text(await predict({ tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }))).toMatch(/At most 8 tags/);
      expect((await predict({ who: "adam" })).isError).toBe(true);
      expect(store.all()).toEqual([]);
    });

    it("accepts a claim and tags at exactly the limit", async () => {
      const result = await predict({
        claim: "x".repeat(500),
        tags: Array.from({ length: 8 }, (_, i) => `t${i}`),
      });
      expect(result.isError).toBeFalsy();
    });

    it("keeps a claim on one line", async () => {
      const result = await predict({ claim: "  The migration\n is done\t by   Friday \n" });
      expect((result.structuredContent?.prediction as { claim: string }).claim).toBe(
        "The migration is done by Friday",
      );
    });

    it("rejects a misspelled parameter instead of dropping it", async () => {
      const result = await predict({ tag: "estimates" });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/Unrecognized key: "tag"/);
      expect(store.all()).toEqual([]);
    });
  });

  describe("resolve", () => {
    beforeEach(async () => {
      await predict();
    });

    it("scores a confident miss without commentary beyond the number", async () => {
      const result = await call("resolve", { id: 1, outcome: "false", note: " Took nine days. " });
      expect(text(result)).toBe(
        "#1 resolved false. You said 90%, so this one scores 0.81 (0 is perfect, 1 is as wrong as it gets).",
      );
      expect(result.structuredContent).toMatchObject({
        brier: 0.81,
        prediction: { status: "resolved", outcome: "false", note: "Took nine days." },
      });
    });

    it("scores a hit", async () => {
      const result = await call("resolve", { id: 1, outcome: "true" });
      expect(result.structuredContent?.brier).toBe(0.01);
    });

    it("voids without scoring", async () => {
      const result = await call("resolve", { id: 1, outcome: "void" });
      expect(text(result)).toBe("#1 voided. It won't count toward any score.");
      expect(result.structuredContent?.brier).toBeNull();
    });

    it("returns readable errors for unknown ids, double resolution and bad outcomes", async () => {
      const missing = await call("resolve", { id: 7, outcome: "true" });
      expect(missing.isError).toBe(true);
      expect(text(missing)).toBe("No prediction with id 7.");

      await call("resolve", { id: 1, outcome: "true" });
      const twice = await call("resolve", { id: 1, outcome: "false" });
      expect(twice.isError).toBe(true);
      expect(text(twice)).toMatch(/#1 was already resolved true .* Pass amend: true if that was a mistake\./);

      expect((await call("resolve", { id: 1, outcome: "maybe" })).isError).toBe(true);
      expect((await call("resolve", { id: 1, outcome: true })).isError).toBe(true);
    });

    it("caps the note in the schema and says by how much it is over", async () => {
      const long = await call("resolve", { id: 1, outcome: "true", note: "x".repeat(1001) });
      expect(long.isError).toBe(true);
      expect(text(long)).toMatch(/The note is 1001 characters; the limit is 1000\./);
      expect(store.get(1)?.outcome).toBeNull();
      expect((await call("resolve", { id: 1, outcome: "true", note: "x".repeat(1000) })).isError).toBeFalsy();
    });

    it("amends when asked", async () => {
      await call("resolve", { id: 1, outcome: "true" });
      const amended = await call("resolve", { id: 1, outcome: "false", amend: true });
      expect(amended.isError).toBeFalsy();
      expect(amended.structuredContent?.prediction).toMatchObject({ outcome: "false", note: "(amended: was true)" });
    });
  });

  describe("list_predictions", () => {
    it("says so when there is nothing", async () => {
      const result = await call("list_predictions");
      expect(text(result)).toBe("No open predictions.");
      expect(result.structuredContent).toEqual({ summary: "No open predictions.", total: 0, predictions: [] });
      expect(text(await call("list_predictions", { status: "resolved", who: "model", tag: "x" }))).toBe(
        "No resolved predictions for the model tagged x.",
      );
    });

    it("shows open predictions and flags the overdue ones as time passes", async () => {
      await predict({ tags: ["estimates"] });
      await predict({ claim: "The flaky test is a race condition", who: "model", probability: 0.7, resolve_by: "2026-03-20" });
      clock = day("2026-03-17");

      const result = await call("list_predictions");
      expect(text(result)).toBe(
        [
          "2 open predictions, 1 overdue.",
          "",
          '#1 me 90% "The migration is done by Friday" (overdue 4d, was due 2026-03-13) [estimates]',
          '#2 model 70% "The flaky test is a race condition" (due 2026-03-20)',
        ].join("\n"),
      );
      expect(result.structuredContent?.predictions).toMatchObject([
        { id: 1, status: "overdue", days_overdue: 4 },
        { id: 2, status: "open", days_overdue: null },
      ]);

      const overdue = await call("list_predictions", { status: "overdue" });
      expect(overdue.structuredContent).toMatchObject({ total: 1, summary: "1 overdue prediction." });
      const models = await call("list_predictions", { status: "all", who: "model" });
      expect(models.structuredContent?.total).toBe(1);
      const tagged = await call("list_predictions", { tag: "Estimates" });
      expect(tagged.structuredContent?.total).toBe(1);
    });

    it("shows outcomes and notes for resolved predictions, and respects the limit", async () => {
      await predict();
      await predict();
      await call("resolve", { id: 1, outcome: "false", note: "Nine days." });
      const resolved = await call("list_predictions", { status: "resolved" });
      expect(text(resolved)).toContain('(resolved false 2026-03-10) Note: Nine days.');

      const limited = await call("list_predictions", { status: "all", limit: 1 });
      expect(limited.structuredContent).toMatchObject({ total: 2, summary: "2 predictions, showing 1." });
      expect((await call("list_predictions", { limit: 0 })).isError).toBe(true);
    });
  });

  describe("scorecard", () => {
    it("has nothing to say about an empty ledger", async () => {
      const result = await call("scorecard");
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        summary: "The ledger is empty. Nothing to score, and nothing to be embarrassed about yet.",
        as_of: "2026-03-10",
        cards: [],
      });
    });

    it("refuses to conclude anything from four predictions", async () => {
      await settle(3, 0.9, "false");
      await settle(1, 0.9, "true");
      const result = await call("scorecard");
      const [card] = result.structuredContent?.cards as Record<string, unknown>[];
      expect(card).toMatchObject({
        who: "me",
        resolved: 4,
        enough_data: false,
        brier: 0.61,
        buckets: [],
        headline: "You have 4 resolved predictions. That is an anecdote, not a track record. Conclusions start at 10.",
      });
      expect(text(result)).toBe(
        [
          "Scorecard as of 2026-03-10",
          "",
          "You: 4 resolved, 0 void, 0 open",
          "Brier score 0.610, which at n=4 is a number and nothing more.",
          "",
          "You have 4 resolved predictions. That is an anecdote, not a track record. Conclusions start at 10.",
        ].join("\n"),
      );
    });

    it("says nothing is resolved when predictions exist but none are settled", async () => {
      await predict();
      const result = await call("scorecard");
      expect(text(result)).toContain("You: 0 resolved, 0 void, 1 open");
      expect(text(result)).toContain("You have nothing resolved yet, so there is nothing to score.");
    });

    it("delivers the verdict once there is enough to go on", async () => {
      await settle(6, 0.9, "true", { tags: ["estimates"] });
      await settle(4, 0.9, "false", { tags: ["estimates"] });
      await settle(2, 0.6, "true", { tags: ["debugging"] });
      await settle(1, 0.9, "void");
      await predict({ resolve_by: "2026-03-11" });
      clock = day("2026-03-12");

      const result = await call("scorecard");
      expect(text(result)).toBe(
        [
          "Scorecard as of 2026-03-12",
          "",
          "You: 12 resolved, 1 void, 1 open (1 overdue)",
          "Brier score 0.302. Always saying 50% scores 0.250. Lower is better.",
          "Average confidence 85%, right 67% of the time: the 18-point gap is within noise at n=12.",
          "",
          "  said     average  happened  95% range",
          "  60-70%   60%      2 of 2    34%-100%   too few to say",
          "  90-100%  90%      6 of 10   31%-83%    overconfident",
          "",
          "By tag",
          "  estimates  n=10  Brier 0.330, overconfident by 30 points",
          "  debugging  n=2   too few to say",
          "",
          "You said 90%. Reality said 6 out of 10.",
        ].join("\n"),
      );
      expect(result.structuredContent?.summary).toBe("You said 90%. Reality said 6 out of 10.");
      const [card] = result.structuredContent?.cards as Record<string, unknown>[];
      expect(card).toMatchObject({
        resolved: 12,
        void: 1,
        open: 1,
        overdue: 1,
        enough_data: true,
        brier: 0.3017,
        base_rate: 0.6667,
        confidence: 0.85,
        accuracy: 0.6667,
        overconfidence: 0.1833,
        // The 90% bucket is damning on its own; the record as a whole is not, yet.
        verdict: "consistent",
      });
    });

    it("excludes void outcomes from every number", async () => {
      await settle(10, 0.8, "true");
      const before = (await call("scorecard")).structuredContent?.cards as Record<string, unknown>[];
      await settle(5, 0.99, "void");
      const after = (await call("scorecard")).structuredContent?.cards as Record<string, unknown>[];
      expect(after[0]).toMatchObject({ ...before[0], void: 5 });
    });

    it("keeps the model's record apart from the user's", async () => {
      await settle(10, 0.8, "true");
      await settle(10, 0.8, "false", { who: "model" });
      const both = await call("scorecard");
      const cards = both.structuredContent?.cards as { who: string; brier: number; headline: string }[];
      expect(cards.map((c) => [c.who, c.brier])).toEqual([
        ["me", 0.04],
        ["model", 0.64],
      ]);
      expect(cards[1]?.headline).toBe("The model said 80%. Reality said 0 out of 10.");
      // Ten for ten at 80% looks too good, but 80% is inside the 95% range for 10 of 10.
      expect(cards[0]?.headline).toMatch(/^None of your buckets falls outside its plausible range\./);
      expect(both.structuredContent?.summary).toBe(`${cards[0]?.headline}\n${cards[1]?.headline}`);

      const onlyModel = await call("scorecard", { who: "model" });
      expect((onlyModel.structuredContent?.cards as unknown[]).length).toBe(1);
      expect(text(onlyModel)).not.toContain("You:");
    });

    it("stays quiet when the record is consistent with the stated odds", async () => {
      await settle(8, 0.8, "true");
      await settle(2, 0.8, "false");
      const [card] = (await call("scorecard")).structuredContent?.cards as { headline: string }[];
      expect(card?.headline).toBe(
        "None of your buckets falls outside its plausible range. That means calibrated, or not enough data to show otherwise.",
      );
    });

    it("scores a single tag on request, and an unused forecaster as an empty card", async () => {
      await settle(10, 0.9, "true", { tags: ["estimates"] });
      await settle(10, 0.9, "false", { tags: ["debugging"] });
      const tagged = await call("scorecard", { tag: "estimates" });
      expect(text(tagged)).toContain("Scorecard as of 2026-03-10, tag estimates");
      expect((tagged.structuredContent?.cards as { brier: number }[])[0]?.brier).toBe(0.01);

      const model = await call("scorecard", { who: "model" });
      expect(model.structuredContent?.cards).toMatchObject([{ who: "model", resolved: 0, brier: null }]);
      const nothing = await call("scorecard", { tag: "nope" });
      expect(nothing.structuredContent?.summary).toMatch(/^The ledger is empty for tag nope\./);
    });
  });

  describe("weekly-reckoning prompt", () => {
    it("is listed", async () => {
      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name)).toEqual(["weekly-reckoning"]);
    });

    it("lays out what is overdue and how to settle it", async () => {
      await predict();
      await predict({ claim: "Not due yet", resolve_by: "2026-04-01" });
      clock = day("2026-03-17");
      const { messages } = await client.getPrompt({ name: "weekly-reckoning" });
      expect(messages).toHaveLength(1);
      const body = (messages[0]?.content as { text: string }).text;
      expect(body).toContain("As of 2026-03-17, these predictions are past their resolve-by date:");
      expect(body).toContain('#1 me 90% "The migration is done by Friday" (overdue 4d, was due 2026-03-13)');
      expect(body).not.toContain("Not due yet");
      expect(body).toContain("void it");
    });

    it("has a different script when nothing is overdue", async () => {
      await predict();
      const { messages } = await client.getPrompt({ name: "weekly-reckoning" });
      expect((messages[0]?.content as { text: string }).text).toMatch(/^Nothing in my prediction ledger is overdue as of 2026-03-10\./);
    });
  });

  describe("ledger resource", () => {
    it("exposes the whole ledger as JSON", async () => {
      await predict({ tags: ["estimates"] });
      await call("resolve", { id: 1, outcome: "true" });
      const { resources } = await client.listResources();
      expect(resources).toMatchObject([{ uri: LEDGER_URI, name: "ledger", mimeType: "application/json" }]);

      const { contents } = await client.readResource({ uri: LEDGER_URI });
      const parsed = JSON.parse((contents[0] as { text: string }).text) as {
        exported_at: string;
        predictions: Record<string, unknown>[];
      };
      expect(parsed.exported_at).toBe(clock.toISOString());
      expect(parsed.predictions).toMatchObject([
        { id: 1, claim: "The migration is done by Friday", outcome: "true", tags: ["estimates"], status: "resolved" },
      ]);
    });
  });

  describe("strict inputs", () => {
    it("publishes additionalProperties: false for every tool", async () => {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        expect(tool.inputSchema, tool.name).toMatchObject({ type: "object", additionalProperties: false });
      }
    });

    it.each([
      ["predict", { claim: "x", probability: 0.5, resolve_by: "2026-03-13", who: "me", tag: "a" }, "tag"],
      ["resolve", { id: 1, outcome: "true", notes: "typo" }, "notes"],
      ["list_predictions", { staus: "open" }, "staus"],
      ["scorecard", { tags: "estimates" }, "tags"],
    ])("%s refuses a misspelled parameter with an isError result that names it", async (name, args, key) => {
      await predict();
      const before = store.all();
      const result = await call(name, args);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(`Unrecognized key: "${key}"`);
      expect(store.all()).toEqual(before);
    });
  });
});
