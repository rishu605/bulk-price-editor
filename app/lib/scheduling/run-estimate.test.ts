/**
 * Start early and the short-window warning (#829): the store's own rate, the lead, and what
 * the page says.
 */

import { describe, expect, it } from "vitest";

import { applyLeadMinutes, estimateMinutes, MAX_LEAD_MINUTES, shortWindowWarning, storeRate } from "./run-estimate";
import { describeSchedule, dueTransition } from "./window";

const run = (rows: number, minutes: number) => ({
  rows,
  startedAt: new Date("2026-12-01T10:00:00Z"),
  finishedAt: new Date(Date.parse("2026-12-01T10:00:00Z") + minutes * 60_000),
});

describe("the store's rate", () => {
  it("is the median of its finished runs, so one slow run does not set it", () => {
    expect(storeRate([run(5_000, 10), run(5_000, 5), run(5_000, 50)])).toBe(500);
    expect(storeRate([run(1_000, 2), run(3_000, 2)])).toBe(1_000);
  });

  it("is nothing from fewer than two runs worth measuring", () => {
    expect(storeRate([run(5_000, 10)])).toBeNull();
    // Too few rows, or too quick, to be more than setup.
    expect(storeRate([run(10, 1), run(40, 1), run(5_000, 10)])).toBeNull();
    expect(storeRate([{ rows: 500, startedAt: new Date(0), finishedAt: new Date(2_000) }, run(5_000, 10)])).toBeNull();
  });
});

describe("Start early", () => {
  it("brings the start forward by the estimate and a quarter again, within a limit", () => {
    expect(estimateMinutes(102_132, 5_000)).toBe(21);
    expect(applyLeadMinutes(102_132, 5_000)).toBe(27);
    expect(applyLeadMinutes(10, 5_000)).toBe(2);
    expect(applyLeadMinutes(10_000_000, 1_000)).toBe(MAX_LEAD_MINUTES);
    expect(applyLeadMinutes(5_000, null)).toBeNull();
  });

  it("is due that many minutes before its start, and its page says so", () => {
    const schedule = {
      kind: "window" as const,
      startAt: "2026-12-04T09:00:00.000Z",
      endAt: "2026-12-04T21:00:00.000Z",
      startEarly: true,
      applyLeadMinutes: 27,
    };
    expect(dueTransition({ schedule, status: "SCHEDULED" }, new Date("2026-12-04T08:32:00Z"))).toBeNull();
    expect(dueTransition({ schedule, status: "SCHEDULED" }, new Date("2026-12-04T08:33:00Z"))).toBe("apply");
    expect(describeSchedule(schedule, "UTC", "SCHEDULED")).toContain("Applying begins about 27 minutes before the start");
    const unmeasured = { ...schedule, applyLeadMinutes: undefined };
    expect(dueTransition({ schedule: unmeasured, status: "SCHEDULED" }, new Date("2026-12-04T08:59:00Z"))).toBeNull();
    expect(describeSchedule(unmeasured, "UTC", "SCHEDULED")).toContain("no finished runs to measure yet");
  });
});

describe("a window shorter than its runs", () => {
  it("is warned about with the store's rate and what it means", () => {
    expect(shortWindowWarning(30, 102_132, 5_000)).toBe(
      "On this store, runs have written about 5,000 prices a minute, so applying 102,132 prices takes about 21 minutes and reverting them about the same. That is longer than this 30-minute window: prices will go live late and come back late. A longer window, a smaller scope, or Start early will help.",
    );
  });

  it("says nothing when it fits, or there is nothing to estimate from", () => {
    expect(shortWindowWarning(60, 102_132, 5_000)).toBeNull();
    expect(shortWindowWarning(30, 102_132, null)).toBeNull();
  });
});
