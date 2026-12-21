import { describe, expect, it } from "vitest";
import { median, percentile, wilson95 } from "../src/stats.ts";

describe("wilson95", () => {
  // Newcombe (1998), "Two-sided confidence intervals for the single proportion", Statistics in Medicine 17, table I, method 3.
  it.each([
    [81, 263, 0.2553, 0.3662],
    [15, 148, 0.0624, 0.1605],
    [0, 20, 0.0, 0.1611],
    [1, 29, 0.0061, 0.1718],
  ])("matches the published interval for %i of %i", (successes, trials, low, high) => {
    const interval = wilson95(successes, trials);
    expect(interval?.low).toBeCloseTo(low, 4);
    expect(interval?.high).toBeCloseTo(high, 4);
  });

  it("stays inside 0 and 1 and never claims certainty", () => {
    expect(wilson95(20, 20)).toEqual({ low: expect.closeTo(0.8389, 4), high: 1 });
    expect(wilson95(0, 1)?.low).toBe(0);
    expect(wilson95(0, 1)?.high).toBeLessThan(1);
    expect(wilson95(0, 0)).toBeNull();
    expect(() => wilson95(3, 2)).toThrow(RangeError);
  });
});

describe("latency", () => {
  it("takes the median and the nearest-rank percentile", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
    const oneToHundred = Array.from({ length: 100 }, (_, index) => 100 - index);
    expect(percentile(oneToHundred, 95)).toBe(95);
    expect(percentile([7, 9], 95)).toBe(9);
    expect(percentile([], 95)).toBeNull();
  });
});
