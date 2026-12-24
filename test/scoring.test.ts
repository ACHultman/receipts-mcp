import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  MIN_BUCKET,
  MIN_RESOLVED,
  baseRate,
  brier,
  bucketIndex,
  calibration,
  fold,
  overconfidence,
  summarize,
  wilson,
  type Resolved,
} from "../src/scoring.js";

const r = (probability: number, happened: boolean): Resolved => ({ probability, happened });
const repeat = (n: number, probability: number, happened: boolean) =>
  Array.from({ length: n }, () => r(probability, happened));

/** Probabilities the tool accepts: strictly inside (0, 1). */
const probability = fc.double({ min: 0.001, max: 0.999, noNaN: true });
const resolved = fc.record({ probability, happened: fc.boolean() });
const ledger = fc.array(resolved, { minLength: 1, maxLength: 60 });
const flip = (items: readonly Resolved[]) =>
  items.map((item) => r(1 - item.probability, !item.happened));

describe("brier", () => {
  it("is null for an empty ledger", () => {
    expect(brier([])).toBeNull();
  });

  it("matches hand-computed values", () => {
    expect(brier([r(0.9, true)])).toBeCloseTo(0.01, 12);
    expect(brier([r(0.9, false)])).toBeCloseTo(0.81, 12);
    // (0.01 + 0.81 + 0.09 + 0.04) / 4
    expect(brier([r(0.9, true), r(0.9, false), r(0.3, false), r(0.8, true)])).toBeCloseTo(0.2375, 12);
  });

  it("gives 0.25 to someone who always says 50%", () => {
    expect(brier([r(0.5, true), r(0.5, false), r(0.5, false)])).toBeCloseTo(0.25, 12);
  });

  it("stays within [0, 1]", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        const score = brier(items);
        expect(score).not.toBeNull();
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("does not care how the claim was phrased: 20% on X is 80% on not-X", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        expect(brier(flip(items))).toBeCloseTo(brier(items) ?? NaN, 10);
      }),
    );
  });

  it("does not care about order", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        expect(brier(items.toReversed())).toBeCloseTo(brier(items) ?? NaN, 10);
      }),
    );
  });

  it("is the size-weighted mean of the scores of any two halves", async () => {
    await fc.assert(
      fc.property(ledger, ledger, (a, b) => {
        const expected =
          ((brier(a) ?? 0) * a.length + (brier(b) ?? 0) * b.length) / (a.length + b.length);
        expect(brier([...a, ...b])).toBeCloseTo(expected, 10);
      }),
    );
  });

  it("is a proper score: honesty beats any other number in expectation", async () => {
    // If the true chance is q, the expected score of saying p is
    // q(1-p)^2 + (1-q)p^2, which is minimised at p = q.
    await fc.assert(
      fc.property(probability, probability, (truth, said) => {
        const expected = (p: number) => truth * (1 - p) ** 2 + (1 - truth) * p ** 2;
        expect(expected(truth)).toBeLessThanOrEqual(expected(said) + 1e-12);
      }),
    );
  });
});

describe("baseRate", () => {
  it("is the fraction that happened", () => {
    expect(baseRate([])).toBeNull();
    expect(baseRate([r(0.9, true), r(0.2, false), r(0.6, true), r(0.6, false)])).toBe(0.5);
  });
});

describe("fold and overconfidence", () => {
  it("is null for an empty ledger", () => {
    expect(fold([])).toBeNull();
    expect(overconfidence([])).toBeNull();
  });

  it("reads 90% claims that land 6 times in 10 as 30 points overconfident", () => {
    const items = [...repeat(6, 0.9, true), ...repeat(4, 0.9, false)];
    expect(fold(items)).toEqual({ confidence: expect.closeTo(0.9, 12) as number, accuracy: 0.6 });
    expect(overconfidence(items)).toBeCloseTo(0.3, 12);
  });

  it("treats a 10% claim that happens as a confident miss", () => {
    expect(fold([r(0.1, true)])).toEqual({ confidence: 0.9, accuracy: 0 });
    expect(fold([r(0.1, false)])).toEqual({ confidence: 0.9, accuracy: 1 });
  });

  it("is negative for the underconfident", () => {
    expect(overconfidence(repeat(10, 0.6, true))).toBeCloseTo(-0.4, 12);
  });

  it("gets nothing from a flat 50%, whatever happens", async () => {
    await fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 30 }), (outcomes) => {
        expect(overconfidence(outcomes.map((o) => r(0.5, o)))).toBe(0);
      }),
    );
  });

  it("does not care how the claim was phrased", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        expect(overconfidence(flip(items))).toBeCloseTo(overconfidence(items) ?? NaN, 10);
      }),
    );
  });

  it("keeps confidence in [0.5, 1) and accuracy in [0, 1]", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        const folded = fold(items);
        expect(folded?.confidence).toBeGreaterThanOrEqual(0.5);
        expect(folded?.confidence).toBeLessThan(1);
        expect(folded?.accuracy).toBeGreaterThanOrEqual(0);
        expect(folded?.accuracy).toBeLessThanOrEqual(1);
      }),
    );
  });
});

describe("wilson", () => {
  it("matches published values", () => {
    // 6 of 10 at 95%: the standard worked example, 0.3127 to 0.8318.
    const sixOfTen = wilson(6, 10);
    expect(sixOfTen.low).toBeCloseTo(0.3127, 3);
    expect(sixOfTen.high).toBeCloseTo(0.8318, 3);
    // 0 of 10: lower bound pinned at 0, upper bound z^2 / (n + z^2).
    const noneOfTen = wilson(0, 10);
    expect(noneOfTen.low).toBe(0);
    expect(noneOfTen.high).toBeCloseTo(0.2775, 3);
    const half = wilson(50, 100);
    expect(half.low).toBeCloseTo(0.4038, 3);
    expect(half.high).toBeCloseTo(0.5962, 3);
  });

  it("knows nothing when there is no data", () => {
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
  });

  it("stays in [0, 1] and contains the observed rate", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 500 }), fc.double({ min: 0, max: 1, noNaN: true }), (n, f) => {
        const hits = Math.round(f * n);
        const { low, high } = wilson(hits, n);
        expect(low).toBeGreaterThanOrEqual(0);
        expect(high).toBeLessThanOrEqual(1);
        expect(low).toBeLessThanOrEqual(hits / n + 1e-12);
        expect(high).toBeGreaterThanOrEqual(hits / n - 1e-12);
      }),
    );
  });

  it("narrows as the same hit rate is observed over more predictions", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 0, max: 10 }), (k, tenths) => {
        const small = wilson(tenths * k, 10 * k);
        const large = wilson(tenths * k * 4, 10 * k * 4);
        expect(large.high - large.low).toBeLessThan(small.high - small.low);
      }),
    );
  });

  it("is symmetric: the interval for misses mirrors the interval for hits", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 200 }), fc.double({ min: 0, max: 1, noNaN: true }), (n, f) => {
        const hits = Math.round(f * n);
        const a = wilson(hits, n);
        const b = wilson(n - hits, n);
        expect(a.low).toBeCloseTo(1 - b.high, 10);
        expect(a.high).toBeCloseTo(1 - b.low, 10);
      }),
    );
  });
});

describe("bucketIndex", () => {
  it("puts round numbers in the bucket they open, despite floats", () => {
    const tenths = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
    expect(tenths.map(bucketIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Values built by arithmetic rather than typed as literals.
    expect(bucketIndex(0.1 + 0.2)).toBe(3);
    expect(bucketIndex(1 - 0.3)).toBe(7);
    expect(bucketIndex(3 * 0.1)).toBe(3);
    // 0.3 * 3 is 0.8999999999999999. Someone meant 90%.
    expect(bucketIndex(0.3 * 3)).toBe(9);
    expect(bucketIndex(0.7 + 0.1)).toBe(8);
  });

  it("handles the edges", () => {
    expect(bucketIndex(0.001)).toBe(0);
    expect(bucketIndex(0.0999)).toBe(0);
    expect(bucketIndex(0.899)).toBe(8);
    expect(bucketIndex(0.999)).toBe(9);
    expect(bucketIndex(0.9999999)).toBe(9);
  });

  it("always lands in 0..9 and never decreases as probability rises", async () => {
    await fc.assert(
      fc.property(probability, probability, (a, b) => {
        const [low, high] = a <= b ? [a, b] : [b, a];
        expect(bucketIndex(low)).toBeGreaterThanOrEqual(0);
        expect(bucketIndex(high)).toBeLessThanOrEqual(9);
        expect(bucketIndex(low)).toBeLessThanOrEqual(bucketIndex(high));
      }),
    );
  });
});

describe("calibration", () => {
  it("returns no buckets for an empty ledger", () => {
    expect(calibration([])).toEqual([]);
  });

  it("puts everything in one bucket when everything was said at 90%", () => {
    const buckets = calibration([...repeat(6, 0.9, true), ...repeat(4, 0.9, false)]);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ lower: 0.9, upper: 1, n: 10, hits: 6, observed: 0.6 });
    expect(buckets[0]?.stated).toBeCloseTo(0.9, 12);
    // 0.9 is outside 0.31..0.83, and further from 50% than reality was.
    expect(buckets[0]?.verdict).toBe("overconfident");
  });

  it("averages the stated probabilities inside a bucket", () => {
    const [bucket] = calibration([r(0.91, true), r(0.95, true), r(0.99, false)]);
    expect(bucket?.stated).toBeCloseTo(0.95, 12);
    expect(bucket?.observed).toBeCloseTo(2 / 3, 12);
  });

  it("omits empty buckets and keeps the rest in ascending order", () => {
    const buckets = calibration([r(0.95, true), r(0.15, false), r(0.55, true)]);
    expect(buckets.map((b) => b.lower)).toEqual([0.1, 0.5, 0.9]);
  });

  it(`gives no verdict below ${MIN_BUCKET} predictions, however bad they look`, () => {
    expect(calibration(repeat(MIN_BUCKET - 1, 0.95, false))[0]?.verdict).toBe("too_few");
    expect(calibration(repeat(MIN_BUCKET, 0.95, false))[0]?.verdict).toBe("overconfident");
  });

  it("calls a bucket consistent when the stated number is inside the interval", () => {
    // 8 of 10 at 80%: dead on.
    const [bucket] = calibration([...repeat(8, 0.8, true), ...repeat(2, 0.8, false)]);
    expect(bucket?.verdict).toBe("consistent");
    // 7 of 10 at 90% looks bad, but 90% is inside 0.40..0.89. Not proven.
    const [murky] = calibration([...repeat(7, 0.88, true), ...repeat(3, 0.88, false)]);
    expect(murky?.verdict).toBe("consistent");
  });

  it("reads low-probability misses the right way round", () => {
    // Said 10%, happened 6 times in 10: too sure it wouldn't.
    expect(calibration([...repeat(6, 0.1, true), ...repeat(4, 0.1, false)])[0]?.verdict).toBe(
      "overconfident",
    );
    // Said 65%, happened every time: not sure enough.
    expect(calibration(repeat(12, 0.65, true))[0]?.verdict).toBe("underconfident");
    // Said 35%, never happened: not sure enough, in the other direction.
    expect(calibration(repeat(12, 0.35, false))[0]?.verdict).toBe("underconfident");
  });

  it("gives mirrored ledgers mirrored verdicts", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        const verdicts = (xs: readonly Resolved[]) => calibration(xs).map((b) => b.verdict);
        // Mirroring moves a prediction at exactly a decile edge into the
        // neighbouring bucket, so keep clear of the edges.
        const interior = items.filter((i) => Math.abs(i.probability * 10 - Math.round(i.probability * 10)) > 1e-3);
        expect(verdicts(flip(interior)).toReversed()).toEqual(verdicts(interior));
      }),
    );
  });

  it("accounts for every prediction exactly once, in the right bucket", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        const buckets = calibration(items);
        expect(buckets.reduce((sum, b) => sum + b.n, 0)).toBe(items.length);
        expect(buckets.reduce((sum, b) => sum + b.hits, 0)).toBe(items.filter((i) => i.happened).length);
        for (const b of buckets) {
          expect(b.n).toBeGreaterThan(0);
          expect(b.hits).toBeLessThanOrEqual(b.n);
          expect(b.stated).toBeGreaterThanOrEqual(b.lower - 1e-6);
          expect(b.stated).toBeLessThanOrEqual(b.upper + 1e-6);
          expect(b.observed).toBe(b.hits / b.n);
          expect(b.interval.low).toBeLessThanOrEqual(b.observed + 1e-12);
          expect(b.interval.high).toBeGreaterThanOrEqual(b.observed - 1e-12);
        }
      }),
    );
  });

  it("recovers the Brier score from its buckets when each bucket holds one stated value", async () => {
    // With one distinct probability per bucket, Brier decomposes exactly as
    // sum over buckets of n * (observed * (1 - stated)^2 + (1 - observed) * stated^2) / N.
    const stated = fc.constantFrom(0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85, 0.95);
    await fc.assert(
      fc.property(
        fc.array(fc.record({ probability: stated, happened: fc.boolean() }), { minLength: 1, maxLength: 60 }),
        (items) => {
          const fromBuckets =
            calibration(items).reduce(
              (sum, b) =>
                sum + b.n * (b.observed * (1 - b.stated) ** 2 + (1 - b.observed) * b.stated ** 2),
              0,
            ) / items.length;
          expect(fromBuckets).toBeCloseTo(brier(items) ?? NaN, 10);
        },
      ),
    );
  });
});

describe("summarize", () => {
  it("handles an empty ledger without inventing numbers", () => {
    expect(summarize([])).toEqual({
      n: 0,
      brier: null,
      baseRate: null,
      confidence: null,
      accuracy: null,
      overconfidence: null,
      verdict: "too_few",
      enough: false,
    });
  });

  it(`withholds judgement below ${MIN_RESOLVED} resolved predictions`, () => {
    expect(summarize(repeat(MIN_RESOLVED - 1, 0.9, true)).enough).toBe(false);
    expect(summarize(repeat(MIN_RESOLVED, 0.9, true)).enough).toBe(true);
    expect(summarize(repeat(MIN_RESOLVED - 1, 0.9, false)).verdict).toBe("too_few");
  });

  it("names the overall gap only when it is more than noise", () => {
    // 90% confident, right 6 times in 10: 0.9 is outside 0.31..0.83.
    expect(summarize([...repeat(6, 0.9, true), ...repeat(4, 0.9, false)]).verdict).toBe("overconfident");
    // 72% confident, right 10 times in 13: a five point gap that proves nothing.
    expect(summarize([...repeat(10, 0.72, true), ...repeat(3, 0.72, false)]).verdict).toBe("consistent");
    // 60% confident and never wrong, in either phrasing.
    expect(summarize(repeat(20, 0.6, true)).verdict).toBe("underconfident");
    expect(summarize(repeat(20, 0.4, false)).verdict).toBe("underconfident");
    // Low-probability claims that keep happening are overconfidence too.
    expect(summarize(repeat(12, 0.1, true)).verdict).toBe("overconfident");
  });

  it("gives the same verdict however the claims were phrased", async () => {
    await fc.assert(
      fc.property(ledger, (items) => {
        expect(summarize(flip(items)).verdict).toBe(summarize(items).verdict);
      }),
    );
  });
});
