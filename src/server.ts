import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

import { daysBetween, isIsoDate, localDate } from "./dates.js";
import { buildCard, renderCard } from "./scorecard.js";
import { LedgerError, isBusy, type Prediction, type Store, type Who } from "./store.js";

export const LEDGER_URI = "receipts://ledger";

const MAX_CLAIM = 500;
const MAX_NOTE = 1000;
const MAX_TAGS = 8;
const TAG = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** A tag as sent: 32 characters once trimmed, with room for a leading "#" and stray spaces. */
const MAX_RAW_TAG = 64;

// The limits are declared in the input schemas, so a client can see them
// before it trips over them. The SDK answers a schema failure with an
// isError result built from these messages, which is why they are sentences.
const EMPTY_CLAIM = "The claim is empty. Say what you think will happen.";
const SCALE = "Probability is a number between 0 and 1, so 90% is 0.9.";

function probabilityMessage(issue: { input?: unknown }): string {
  if (issue.input !== 0 && issue.input !== 1) return SCALE;
  const nearest = issue.input === 1 ? 0.99 : 0.01;
  return `Probability must be strictly between 0 and 1. Certainty isn't a forecast; ${nearest} at least admits you could be wrong.`;
}

const lengthOf = (input: unknown): number =>
  typeof input === "string" || Array.isArray(input) ? input.length : 0;

const LONG_TAG = "A tag is at most 32 characters.";

const tagFilter = (description: string) =>
  z.string().max(MAX_RAW_TAG, LONG_TAG).optional().describe(description);

const INSTRUCTIONS = [
  "receipts is a prediction ledger. When the user states a checkable forecast that a decision rests on",
  "(an estimate, a diagnosis with a confidence, a bet about what will happen), offer to log it with `predict`.",
  "Log your own forecasts with who: \"model\". Resolve predictions when the outcome becomes known.",
  "`scorecard` reports calibration, separately for the user and the model.",
  "Be sparing: one line when you log something, and no soliciting predictions mid-task.",
].join(" ");

// ---- wire shapes -----------------------------------------------------------

const who = z.enum(["me", "model"]);
const outcome = z.enum(["true", "false", "void"]);

const verdict = z
  .enum(["overconfident", "underconfident", "consistent", "too_few"])
  .describe('"consistent" means the data cannot tell the stated odds from the results.');

const predictionShape = z.object({
  id: z.number().int(),
  claim: z.string(),
  probability: z.number(),
  who,
  resolve_by: z.string().describe("YYYY-MM-DD"),
  created_at: z.string().describe("ISO 8601 UTC"),
  tags: z.array(z.string()),
  status: z.enum(["open", "overdue", "resolved"]),
  days_overdue: z.number().int().nullable(),
  outcome: outcome.nullable(),
  resolved_at: z.string().nullable(),
  note: z.string().nullable(),
});
type WirePrediction = z.infer<typeof predictionShape>;

const cardShape = z.object({
  who,
  resolved: z.number().int().describe("Scored predictions: resolved true or false."),
  void: z.number().int(),
  open: z.number().int(),
  overdue: z.number().int(),
  enough_data: z.boolean().describe("False below 10 resolved predictions. Draw no conclusions then."),
  brier: z.number().nullable().describe("0 is perfect, 0.25 is always saying 50%, 1 is the worst."),
  base_rate: z.number().nullable().describe("Fraction of scored predictions that came true."),
  confidence: z.number().nullable().describe("Mean stated confidence in the favoured side."),
  accuracy: z.number().nullable().describe("How often the favoured side happened."),
  overconfidence: z.number().nullable().describe("confidence - accuracy. Positive is overconfident."),
  verdict: verdict.describe("Whether that gap is more than noise at this sample size."),
  buckets: z.array(
    z.object({
      range: z.string(),
      n: z.number().int(),
      hits: z.number().int(),
      stated: z.number().describe("Mean stated probability in this bucket."),
      observed: z.number().describe("Fraction that happened."),
      low: z.number().describe("Lower end of the 95% Wilson interval around observed."),
      high: z.number(),
      verdict,
    }),
  ),
  by_tag: z.array(
    z.object({
      tag: z.string(),
      n: z.number().int(),
      brier: z.number().nullable(),
      overconfidence: z.number().nullable(),
      verdict,
      enough_data: z.boolean(),
    }),
  ),
  headline: z.string(),
});

function toWire(p: Prediction, today: string): WirePrediction {
  const overdue = p.outcome === null && p.resolveBy < today;
  return {
    id: p.id,
    claim: p.claim,
    probability: p.probability,
    who: p.who,
    resolve_by: p.resolveBy,
    created_at: p.createdAt,
    tags: p.tags,
    status: p.outcome !== null ? "resolved" : overdue ? "overdue" : "open",
    days_overdue: overdue ? daysBetween(p.resolveBy, today) : null,
    outcome: p.outcome,
    resolved_at: p.resolvedAt,
    note: p.note,
  };
}

// ---- copy ------------------------------------------------------------------

const percent = (probability: number): string => `${Number((probability * 100).toFixed(1))}%`;
const owner = (w: Who): string => (w === "me" ? "you" : "the model");

function line(p: WirePrediction): string {
  const state =
    p.status === "resolved"
      ? `resolved ${p.outcome ?? ""} ${p.resolved_at ? localDate(new Date(p.resolved_at)) : ""}`.trimEnd()
      : p.status === "overdue"
        ? `overdue ${p.days_overdue ?? 0}d, was due ${p.resolve_by}`
        : `due ${p.resolve_by}`;
  const tags = p.tags.length > 0 ? ` [${p.tags.join(", ")}]` : "";
  const note = p.note ? ` Note: ${p.note}` : "";
  return `#${p.id} ${p.who} ${percent(p.probability)} "${p.claim}" (${state})${tags}${note}`;
}

// ---- results ---------------------------------------------------------------

/**
 * Every result carries the same information twice: readable text for clients
 * that forward `content` to the model, and `structuredContent` for clients
 * that prefer data. `summary` appears in both so the one-line verdict
 * survives whichever the client picks.
 */
function ok(structured: { summary: string; [key: string]: unknown }, detail?: string): CallToolResult {
  const text = detail ? `${structured.summary}\n\n${detail}` : structured.summary;
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/** A tool execution error: the model can read it, fix the arguments, and retry. */
function fail(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** What the model is told when the failure is the server's, not the caller's. */
export const INTERNAL_ERROR =
  "Something went wrong inside the receipts server, not with your arguments. The details are in its log (stderr), not here. Retrying the same call is unlikely to help; tell the user.";

export const BUSY =
  "The ledger is busy: another program is writing to it. Nothing was changed. Try again in a moment.";

/**
 * Two kinds of failure. The ones the ledger expects (LedgerError, and SQLite
 * saying another process holds the write lock) are already sentences the
 * caller can act on, and pass through. Anything else is a bug or the
 * machine: an exception message such as "EACCES: permission denied, open
 * '/Users/you/...'" is no use to a model and does not belong in a
 * transcript, so it goes to stderr in full and the caller gets one fixed sentence.
 */
function describeFailure(error: unknown): string {
  if (error instanceof LedgerError) return error.message;
  if (isBusy(error)) return BUSY;
  console.error("receipts: unexpected error:", error);
  return INTERNAL_ERROR;
}

function guard<A>(handler: (args: A) => CallToolResult): (args: A) => CallToolResult {
  return (args) => {
    try {
      return handler(args);
    } catch (error) {
      return fail(describeFailure(error));
    }
  };
}

/**
 * The same sorting for prompts and resources. They have no isError result,
 * so the failure is still a protocol error, but one that carries the sorted
 * message instead of whatever the exception said.
 */
function shield<A extends unknown[], R>(handler: (...args: A) => R): (...args: A) => R {
  return (...args) => {
    try {
      return handler(...args);
    } catch (error) {
      throw new Error(describeFailure(error), { cause: error });
    }
  };
}

function normalizeTags(raw: readonly string[] | undefined): string[] {
  const tags = [...new Set((raw ?? []).map((tag) => tag.trim().toLowerCase().replace(/^#/, "")))];
  for (const tag of tags) {
    if (!TAG.test(tag)) {
      throw new LedgerError(
        `Tag "${tag}" won't work. Tags are short lowercase words: letters, digits, "-" or "_", e.g. "estimates".`,
      );
    }
  }
  return tags;
}

// ---- server ----------------------------------------------------------------

export interface ServerOptions {
  store: Store;
  version: string;
  /** Injectable clock, so tests can have a Tuesday whenever they need one. */
  now?: () => Date;
}

export function createServer({ store, version, now = () => new Date() }: ServerOptions): McpServer {
  const server = new McpServer(
    { name: "receipts", title: "Receipts", version },
    { instructions: INSTRUCTIONS },
  );
  const today = () => localDate(now());

  server.registerTool(
    "predict",
    {
      title: "Log a prediction",
      description: [
        "Put a prediction on the record so it can be checked later.",
        "Use when the user states a checkable forecast, with or without a number attached",
        '("this migration will take two days", "90% that flaky test is a race condition", "nobody will notice if we ship Friday"),',
        'or when you make one yourself that the work depends on ("this fix resolves the flake"); log yours with who: "model".',
        "A good entry is one a neutral observer could mark true or false on the resolve-by date.",
        "Don't log preferences, vague hopes, or anything uncheckable; rephrase the claim until it is checkable, or skip it.",
        "If the user gave no probability, ask for one instead of inventing theirs. For your own, give your honest number.",
        "Say in one short line that you logged it. Never log silently, and don't interrupt focused work to collect predictions.",
        "Entries can't be edited or deleted afterwards, only resolved or voided.",
      ].join(" "),
      inputSchema: z.strictObject({
        claim: z
          .string()
          .min(1, EMPTY_CLAIM)
          .max(MAX_CLAIM, {
            error: (issue) =>
              `The claim is ${lengthOf(issue.input)} characters; the limit is ${MAX_CLAIM}. One sentence is plenty.`,
          })
          .describe(
            'The forecast as one specific, falsifiable sentence, with the deadline or threshold in the text. "The billing migration is fully cut over by end of day Thursday", not "the migration will go fine".',
          ),
        probability: z
          .number()
          .gt(0, { error: probabilityMessage })
          .lt(1, { error: probabilityMessage })
          .describe(
            "Chance the claim turns out true, strictly between 0 and 1 (0.9 means 90%). Exactly 0 and 1 are rejected.",
          ),
        resolve_by: z
          .string()
          .describe("Date by which the outcome will be known, YYYY-MM-DD. Today or later."),
        who: who.describe(
          '"me" if the user is making the prediction, "model" if you are. They are scored separately.',
        ),
        tags: z
          .array(z.string().max(MAX_RAW_TAG, LONG_TAG))
          .max(MAX_TAGS, `At most ${MAX_TAGS} tags per prediction.`)
          .optional()
          .describe(
            'Optional short lowercase labels for grouping the scorecard, e.g. ["estimates"], ["debugging"]. Letters, digits, "-" and "_", at most 32 characters each. Reuse existing tags where they fit.',
          ),
      }),
      outputSchema: z.object({ summary: z.string(), prediction: predictionShape }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guard(({ claim, probability, resolve_by, who: by, tags }) => {
      // One claim is one line: a stray newline would break every listing it appears in.
      const text = claim.trim().replace(/\s+/g, " ");
      // The schema lets whitespace through; the ledger does not.
      if (text.length === 0) return fail(EMPTY_CLAIM);
      if (!isIsoDate(resolve_by)) {
        return fail(`resolve_by "${resolve_by}" is not a calendar date. Use YYYY-MM-DD, e.g. ${today()}.`);
      }
      if (resolve_by < today()) {
        return fail(
          `resolve_by ${resolve_by} is in the past (today is ${today()}). A prediction logged after the fact is a memory.`,
        );
      }

      const saved = store.add(
        { claim: text, probability, who: by, resolveBy: resolve_by, tags: normalizeTags(tags) },
        now(),
      );
      const prediction = toWire(saved, today());
      return ok({
        summary: `Logged #${saved.id} for ${owner(by)}: ${percent(probability)} that "${text}". Due ${resolve_by}.`,
        prediction,
      });
    }),
  );

  server.registerTool(
    "resolve",
    {
      title: "Resolve a prediction",
      description: [
        "Record what actually happened to a logged prediction.",
        "Use when an outcome becomes known in conversation (the migration shipped, the test was not a race condition after all) or while working through overdue predictions.",
        '"true" means the claim as written came true; "false" means it did not.',
        '"void" means it can no longer be judged fairly (the project was cancelled, the claim turned out ambiguous); void predictions are excluded from all scoring.',
        "Judge the claim as written, not as it was meant in hindsight. If it's unclear what happened, ask the user rather than guessing.",
        "Find ids with list_predictions.",
      ].join(" "),
      inputSchema: z.strictObject({
        id: z.number().int().positive().describe("Prediction id, the number after # in list_predictions."),
        outcome: outcome.describe('"true", "false", or "void".'),
        note: z
          .string()
          .max(MAX_NOTE, {
            error: (issue) => `The note is ${lengthOf(issue.input)} characters; the limit is ${MAX_NOTE}.`,
          })
          .optional()
          .describe("Optional short note on what happened or why, kept with the prediction."),
        amend: z
          .boolean()
          .optional()
          .describe(
            "Set true only to correct a prediction that was resolved by mistake. The earlier outcome is kept in the note.",
          ),
      }),
      outputSchema: z.object({
        summary: z.string(),
        prediction: predictionShape,
        brier: z
          .number()
          .nullable()
          .describe("Squared error for this one prediction, 0 to 1. Null when void."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    guard(({ id, outcome: result, note, amend }) => {
      const trimmed = note?.trim();
      const saved = store.resolve(id, result, { note: trimmed === "" ? undefined : trimmed, amend, now: now() });
      const prediction = toWire(saved, today());
      if (result === "void") {
        return ok({
          summary: `#${id} voided. It won't count toward any score.`,
          prediction,
          brier: null,
        });
      }
      const miss = saved.probability - (result === "true" ? 1 : 0);
      const score = Math.round(miss * miss * 1e4) / 1e4;
      const subject = saved.who === "me" ? "You" : "The model";
      return ok({
        summary: `#${id} resolved ${result}. ${subject} said ${percent(saved.probability)}, so this one scores ${score} (0 is perfect, 1 is as wrong as it gets).`,
        prediction,
        brier: score,
      });
    }),
  );

  server.registerTool(
    "list_predictions",
    {
      title: "List predictions",
      description: [
        "List predictions in the ledger.",
        "Use to find an id before resolving, to see what is open or overdue, or when the user asks what they or you have on the record.",
        '"overdue" means still open and past its resolve-by date.',
      ].join(" "),
      inputSchema: z.strictObject({
        status: z
          .enum(["open", "overdue", "resolved", "all"])
          .optional()
          .describe('Defaults to "open", which includes overdue ones.'),
        who: who.optional().describe("Only the user's (\"me\") or only the model's predictions."),
        tag: tagFilter("Only predictions carrying this tag."),
        limit: z.number().int().min(1).max(200).optional().describe("Defaults to 50."),
      }),
      outputSchema: z.object({
        summary: z.string(),
        total: z.number().int().describe("Matches before the limit was applied."),
        predictions: z.array(predictionShape),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(({ status = "open", who: by, tag, limit = 50 }) => {
      const date = today();
      const { predictions, total } = store.list({
        status,
        today: date,
        who: by,
        tag: tag === undefined ? undefined : normalizeTags([tag])[0],
        limit,
      });
      const wire = predictions.map((p) => toWire(p, date));
      const overdue = wire.filter((p) => p.status === "overdue").length;
      const label = status === "all" ? "" : ` ${status}`;
      let summary =
        total === 0
          ? `No${label} predictions${by ? ` for ${owner(by)}` : ""}${tag ? ` tagged ${tag}` : ""}.`
          : `${total}${label} ${total === 1 ? "prediction" : "predictions"}`;
      if (total > 0) {
        if (wire.length < total) summary += `, showing ${wire.length}`;
        if (status === "open" && overdue > 0) summary += `, ${overdue} overdue`;
        summary += ".";
      }
      return ok({ summary, total, predictions: wire }, wire.map(line).join("\n"));
    }),
  );

  server.registerTool(
    "scorecard",
    {
      title: "Calibration scorecard",
      description: [
        "Score the resolved predictions: Brier score, a calibration table of what was said against what happened, and overconfidence by tag.",
        "The user's predictions and the model's are scored separately.",
        "Use when the user asks how calibrated they are, how your own predictions have held up, or after resolving a batch.",
        "Below 10 resolved predictions it reports counts and declines to conclude anything. Pass that caveat on as is; don't fill the gap with interpretation.",
        "A calibration bucket is only called over- or underconfident when the stated probability falls outside the 95% interval around what happened.",
      ].join(" "),
      inputSchema: z.strictObject({
        who: who.optional().describe("Score only the user (\"me\") or only the model. Defaults to both, separately."),
        tag: tagFilter("Score only predictions carrying this tag."),
      }),
      outputSchema: z.object({
        summary: z.string(),
        as_of: z.string().describe("YYYY-MM-DD"),
        cards: z.array(cardShape),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(({ who: by, tag }) => {
      const date = today();
      const filter = tag === undefined ? undefined : normalizeTags([tag])[0];
      const all = store.all().filter((p) => filter === undefined || p.tags.includes(filter));
      const cards = (by ? [by] : (["me", "model"] as const))
        .map((w) => buildCard(w, all, date))
        // The breakdown by tag says nothing new when one tag was asked for.
        .map((card) => (filter === undefined ? card : { ...card, by_tag: [] }))
        // With no filter, leave out a forecaster who has never logged anything.
        .filter((card) => by !== undefined || card.resolved + card.void + card.open > 0);

      if (cards.length === 0) {
        return ok({
          summary: `The ledger is empty${filter ? ` for tag ${filter}` : ""}. Nothing to score, and nothing to be embarrassed about yet.`,
          as_of: date,
          cards,
        });
      }
      const summary = cards.map((card) => card.headline).join("\n");
      const heading = `Scorecard as of ${date}${filter ? `, tag ${filter}` : ""}`;
      return {
        content: [{ type: "text", text: [heading, ...cards.map(renderCard)].join("\n\n") }],
        structuredContent: { summary, as_of: date, cards },
      };
    }),
  );

  server.registerPrompt(
    "weekly-reckoning",
    {
      title: "Weekly reckoning",
      description:
        "Walk through every overdue prediction, settle each one, then read out the scorecard.",
    },
   shield(() => {
      const date = today();
      const { predictions } = store.list({ status: "overdue", today: date });
      const overdue = predictions.map((p) => line(toWire(p, date)));
      const text =
        overdue.length === 0
          ? [
              `Nothing in my prediction ledger is overdue as of ${date}.`,
              "Call list_predictions to show me what is still open and when it comes due, then call scorecard and tell me plainly where things stand.",
            ].join("\n")
          : [
              `Time to settle up. As of ${date}, these predictions are past their resolve-by date:`,
              "",
              ...overdue,
              "",
              "Go through them one at a time, oldest first.",
              'For mine ("me"), ask me what actually happened. For yours ("model"), check whatever you can verify yourself first, then confirm with me.',
              "Resolve each with true, false, or void, and add a short note if the story is worth keeping.",
              "Hold me to the claim as written. If it really is ambiguous, void it; don't let me reinterpret it into a win.",
              "When none are left, call scorecard and tell me the result plainly. If there are fewer than 10 resolved, say so and leave it there.",
            ].join("\n");
      return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
    }),
  );

  server.registerResource(
    "ledger",
    LEDGER_URI,
    {
      title: "Prediction ledger",
      description: "Every prediction in the ledger as JSON, oldest first. This is also the export format.",
      mimeType: "application/json",
    },
    shield((uri: URL) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: exportLedger(store, now()) }],
    })),
  );

  return server;
}

/** The whole ledger as pretty-printed JSON. Shared by the resource and `receipts-mcp export`. */
export function exportLedger(store: Store, now: Date): string {
  const date = localDate(now);
  return JSON.stringify(
    { exported_at: now.toISOString(), predictions: store.all().map((p) => toWire(p, date)) },
    null,
    2,
  );
}
