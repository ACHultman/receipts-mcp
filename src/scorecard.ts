import {
  MIN_RESOLVED,
  calibration,
  summarize,
  type Bucket,
  type Resolved,
  type Verdict,
} from "./scoring.js";
import type { Prediction, Who } from "./store.js";

/** One forecaster's record, in the shape the scorecard tool returns. */
export interface Card {
  who: Who;
  resolved: number;
  void: number;
  open: number;
  overdue: number;
  enough_data: boolean;
  brier: number | null;
  base_rate: number | null;
  confidence: number | null;
  accuracy: number | null;
  overconfidence: number | null;
  verdict: Verdict;
  buckets: CardBucket[];
  by_tag: TagRow[];
  headline: string;
}

export interface CardBucket {
  range: string;
  n: number;
  hits: number;
  stated: number;
  observed: number;
  low: number;
  high: number;
  verdict: Verdict;
}

export interface TagRow {
  tag: string;
  n: number;
  brier: number | null;
  overconfidence: number | null;
  verdict: Verdict;
  enough_data: boolean;
}

const round = (value: number | null): number | null =>
  value === null ? null : Math.round(value * 1e4) / 1e4;
const pct = (value: number): string => `${Math.round(value * 100)}%`;

function scored(predictions: readonly Prediction[]): Resolved[] {
  return predictions
    .filter((p) => p.outcome === "true" || p.outcome === "false")
    .map((p) => ({ probability: p.probability, happened: p.outcome === "true" }));
}

export function buildCard(who: Who, predictions: readonly Prediction[], today: string): Card {
  const mine = predictions.filter((p) => p.who === who);
  const items = scored(mine);
  const summary = summarize(items);
  const open = mine.filter((p) => p.outcome === null);
  const buckets = summary.enough ? calibration(items) : [];

  const tags = [...new Set(mine.flatMap((p) => p.tags))].sort();
  const by_tag = tags
    .map((tag): TagRow => {
      const s = summarize(scored(mine.filter((p) => p.tags.includes(tag))));
      return {
        tag,
        n: s.n,
        brier: round(s.brier),
        overconfidence: round(s.overconfidence),
        verdict: s.verdict,
        enough_data: s.enough,
      };
    })
    .filter((row) => row.n > 0)
    .sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));

  return {
    who,
    resolved: summary.n,
    void: mine.filter((p) => p.outcome === "void").length,
    open: open.length,
    overdue: open.filter((p) => p.resolveBy < today).length,
    enough_data: summary.enough,
    brier: round(summary.brier),
    base_rate: round(summary.baseRate),
    confidence: round(summary.confidence),
    accuracy: round(summary.accuracy),
    overconfidence: round(summary.overconfidence),
    verdict: summary.verdict,
    buckets: buckets.map(toCardBucket),
    by_tag,
    headline: headline(who, summary.n, buckets),
  };
}

function toCardBucket(bucket: Bucket): CardBucket {
  return {
    range: `${Math.round(bucket.lower * 100)}-${Math.round(bucket.upper * 100)}%`,
    n: bucket.n,
    hits: bucket.hits,
    stated: round(bucket.stated) ?? 0,
    observed: round(bucket.observed) ?? 0,
    low: round(bucket.interval.low) ?? 0,
    high: round(bucket.interval.high) ?? 1,
    verdict: bucket.verdict,
  };
}

/** The one line of commentary a scorecard is allowed. */
function headline(who: Who, n: number, buckets: readonly Bucket[]): string {
  const me = who === "me";
  if (n === 0) {
    return `${me ? "You have" : "The model has"} nothing resolved yet, so there is nothing to score.`;
  }
  if (n < MIN_RESOLVED) {
    const noun = n === 1 ? "prediction" : "predictions";
    return `${me ? "You have" : "The model has"} ${n} resolved ${noun}. That is an anecdote, not a track record. Conclusions start at ${MIN_RESOLVED}.`;
  }
  const worst = buckets
    .filter((b) => b.verdict === "overconfident" || b.verdict === "underconfident")
    .sort((a, b) => Math.abs(b.stated - b.observed) - Math.abs(a.stated - a.observed))[0];
  if (!worst) {
    return `None of ${me ? "your" : "the model's"} buckets falls outside its plausible range. That means calibrated, or not enough data to show otherwise.`;
  }
  return `${me ? "You" : "The model"} said ${pct(worst.stated)}. Reality said ${worst.hits} out of ${worst.n}.`;
}

/** Names the gap only when it is more than noise; otherwise says that instead. */
function gapPhrase(gap: number, verdict: Verdict, n: number): string {
  const points = Math.round(Math.abs(gap) * 100);
  const size = `${points} ${points === 1 ? "point" : "points"}`;
  if (verdict === "overconfident" || verdict === "underconfident") return `${verdict} by ${size}`;
  return points === 0 ? "no gap" : `the ${points}-point gap is within noise at n=${n}`;
}

const VERDICT_TEXT: Record<Verdict, string> = {
  overconfident: "overconfident",
  underconfident: "underconfident",
  consistent: "consistent",
  too_few: "too few to say",
};

function table(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  }
  return rows.map((row) =>
    `  ${row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ")}`.trimEnd(),
  );
}

export function renderCard(card: Card): string {
  const name = card.who === "me" ? "You" : "The model";
  const counts = [
    `${card.resolved} resolved`,
    `${card.void} void`,
    `${card.open} open${card.overdue > 0 ? ` (${card.overdue} overdue)` : ""}`,
  ].join(", ");
  const lines = [`${name}: ${counts}`];

  if (card.brier !== null && card.enough_data) {
    lines.push(`Brier score ${card.brier.toFixed(3)}. Always saying 50% scores 0.250. Lower is better.`);
    if (card.confidence !== null && card.accuracy !== null && card.overconfidence !== null) {
      lines.push(
        `Average confidence ${pct(card.confidence)}, right ${pct(card.accuracy)} of the time: ${gapPhrase(card.overconfidence, card.verdict, card.resolved)}.`,
      );
    }
  } else if (card.brier !== null) {
    lines.push(`Brier score ${card.brier.toFixed(3)}, which at n=${card.resolved} is a number and nothing more.`);
  }

  if (card.buckets.length > 0) {
    lines.push(
      "",
      ...table([
        ["said", "average", "happened", "95% range", ""],
        ...card.buckets.map((b) => [
          b.range,
          pct(b.stated),
          `${b.hits} of ${b.n}`,
          `${pct(b.low)}-${pct(b.high)}`,
          VERDICT_TEXT[b.verdict],
        ]),
      ]),
    );
  }

  if (card.by_tag.length > 0) {
    lines.push(
      "",
      "By tag",
      ...table(
        card.by_tag.map((row) =>
          row.enough_data && row.brier !== null && row.overconfidence !== null
            ? [row.tag, `n=${row.n}`, `Brier ${row.brier.toFixed(3)}, ${gapPhrase(row.overconfidence, row.verdict, row.n)}`]
            : [row.tag, `n=${row.n}`, "too few to say"],
        ),
      ),
    );
  }

  lines.push("", card.headline);
  return lines.join("\n");
}
