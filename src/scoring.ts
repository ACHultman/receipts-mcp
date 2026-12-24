/**
 * Scoring math. Pure functions, no I/O, no dates.
 *
 * Everything here takes resolved predictions only: a stated probability
 * strictly between 0 and 1, and whether the thing happened. Void outcomes
 * never reach this module.
 */

export interface Resolved {
  probability: number;
  happened: boolean;
}

/** Below this many resolved predictions, a scorecard states numbers but no conclusions. */
export const MIN_RESOLVED = 10;
/** Below this many predictions, a calibration bucket gets no verdict. */
export const MIN_BUCKET = 5;

const BUCKETS = 10;
const Z_95 = 1.959963984540054;

/**
 * Mean squared error between stated probability and outcome.
 * 0 is perfect, 0.25 is what always saying 50% earns, 1 is confidently wrong every time.
 */
export function brier(items: readonly Resolved[]): number | null {
  if (items.length === 0) return null;
  let sum = 0;
  for (const { probability, happened } of items) {
    const miss = probability - (happened ? 1 : 0);
    sum += miss * miss;
  }
  return sum / items.length;
}

/** Fraction of predictions that came true. */
export function baseRate(items: readonly Resolved[]): number | null {
  if (items.length === 0) return null;
  return items.filter((item) => item.happened).length / items.length;
}

export interface Folded {
  /** Mean of max(p, 1 - p): how sure the forecaster claimed to be. */
  confidence: number;
  /** How often the favoured side actually happened. */
  accuracy: number;
}

/**
 * Fold every prediction onto its favoured side: 20% on X counts as 80% on
 * not-X. A flat 50% has no favoured side, so it scores half a hit, which
 * makes it contribute exactly zero to the gap between the two numbers.
 */
export function fold(items: readonly Resolved[]): Folded | null {
  if (items.length === 0) return null;
  let confidence = 0;
  let correct = 0;
  for (const { probability, happened } of items) {
    confidence += Math.max(probability, 1 - probability);
    correct += probability === 0.5 ? 0.5 : probability > 0.5 === happened ? 1 : 0;
  }
  return { confidence: confidence / items.length, accuracy: correct / items.length };
}

/** Confidence minus accuracy on the favoured side. Positive means overconfident. */
export function overconfidence(items: readonly Resolved[]): number | null {
  const folded = fold(items);
  return folded ? folded.confidence - folded.accuracy : null;
}

export interface Interval {
  low: number;
  high: number;
}

/**
 * Wilson score interval for a binomial proportion. Unlike the textbook
 * p +/- 1.96 * se, it behaves at small n and at 0 or n hits, which is
 * exactly where a personal ledger lives.
 */
export function wilson(hits: number, n: number, z: number = Z_95): Interval {
  if (n <= 0) return { low: 0, high: 1 };
  const p = hits / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/** Decile index 0..9 for a probability in (0, 1). 0.9 lands in 90-100, not 80-90. */
export function bucketIndex(probability: number): number {
  // Round before flooring so the bucket never depends on float error:
  // 0.3 * 10 is 3.0000000000000004, and some neighbour is bound to err low.
  const index = Math.floor(Math.round(probability * 1e6) / 1e5);
  return Math.min(BUCKETS - 1, Math.max(0, index));
}

export type Verdict = "overconfident" | "underconfident" | "consistent" | "too_few";

export interface Bucket {
  /** Inclusive lower edge, e.g. 0.9. */
  lower: number;
  /** Exclusive upper edge, except the last bucket which includes everything below 1. */
  upper: number;
  n: number;
  hits: number;
  /** Mean stated probability of the predictions in this bucket. */
  stated: number;
  /** Fraction that happened. */
  observed: number;
  /** 95% Wilson interval around `observed`. */
  interval: Interval;
  verdict: Verdict;
}

/**
 * Group predictions into deciles by stated probability and compare what was
 * said with what happened. Empty buckets are omitted.
 *
 * A bucket only gets called over- or underconfident when it has at least
 * MIN_BUCKET predictions and the stated probability falls outside the 95%
 * interval around the observed rate. Otherwise the honest answer is that the
 * data can't tell.
 */
export function calibration(items: readonly Resolved[]): Bucket[] {
  const groups = Array.from({ length: BUCKETS }, () => ({ n: 0, hits: 0, statedSum: 0 }));
  for (const { probability, happened } of items) {
    const group = groups[bucketIndex(probability)];
    if (!group) continue;
    group.n += 1;
    group.statedSum += probability;
    if (happened) group.hits += 1;
  }

  const buckets: Bucket[] = [];
  groups.forEach((group, index) => {
    if (group.n === 0) return;
    const stated = group.statedSum / group.n;
    const observed = group.hits / group.n;
    const interval = wilson(group.hits, group.n);
    buckets.push({
      lower: index / BUCKETS,
      upper: (index + 1) / BUCKETS,
      n: group.n,
      hits: group.hits,
      stated,
      observed,
      interval,
      verdict: verdictFor(group.n, stated, observed, interval),
    });
  });
  return buckets;
}

function verdictFor(n: number, stated: number, observed: number, interval: Interval): Verdict {
  if (n < MIN_BUCKET) return "too_few";
  if (stated >= interval.low && stated <= interval.high) return "consistent";
  // Overconfident means the stated number was further from 50% than reality:
  // said 90% and got 60%, or said 10% and got 40%.
  const moreExtremeThanReality = (stated - 0.5) * (stated - observed) > 0;
  return moreExtremeThanReality ? "overconfident" : "underconfident";
}

function overallVerdict(n: number, folded: Folded | null): Verdict {
  if (!folded || n < MIN_RESOLVED) return "too_few";
  const { low, high } = wilson(folded.accuracy * n, n);
  if (folded.confidence >= low && folded.confidence <= high) return "consistent";
  return folded.confidence > folded.accuracy ? "overconfident" : "underconfident";
}

export interface Summary {
  n: number;
  brier: number | null;
  baseRate: number | null;
  confidence: number | null;
  accuracy: number | null;
  overconfidence: number | null;
  /**
   * Whether the gap between confidence and accuracy is more than noise: the
   * same test the buckets get, applied to the whole record.
   */
  verdict: Verdict;
  /** False when n is below MIN_RESOLVED. The numbers are still real; they just don't mean much. */
  enough: boolean;
}

export function summarize(items: readonly Resolved[]): Summary {
  const folded = fold(items);
  return {
    n: items.length,
    brier: brier(items),
    baseRate: baseRate(items),
    confidence: folded?.confidence ?? null,
    accuracy: folded?.accuracy ?? null,
    overconfidence: folded ? folded.confidence - folded.accuracy : null,
    verdict: overallVerdict(items.length, folded),
    enough: items.length >= MIN_RESOLVED,
  };
}
