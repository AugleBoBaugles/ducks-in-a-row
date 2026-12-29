// tests/unit/usageLimits.test.js
// Unit tests for the daily budget counter that protects the host's API keys.

import { describe, it, expect } from "vitest";
import { createDailyBudget } from "../../middleware/usageLimits.js";

describe("createDailyBudget", () => {
  it("allows usage up to the limit, then refuses", () => {
    const budget = createDailyBudget(3);
    expect(budget.tryConsume()).toBe(true);
    expect(budget.tryConsume(2)).toBe(true);
    expect(budget.tryConsume()).toBe(false);
    expect(budget.remaining()).toBe(0);
  });

  it("refuses an amount that would overshoot without counting it", () => {
    const budget = createDailyBudget(10);
    budget.tryConsume(8);
    expect(budget.tryConsume(5)).toBe(false);
    expect(budget.remaining()).toBe(2);
  });

  it("resets at the start of a new UTC day", () => {
    let now = new Date("2026-12-28T23:59:00Z");
    const budget = createDailyBudget(1, () => now);

    expect(budget.tryConsume()).toBe(true);
    expect(budget.tryConsume()).toBe(false);

    now = new Date("2026-12-29T00:01:00Z");
    expect(budget.tryConsume()).toBe(true);
  });
});
