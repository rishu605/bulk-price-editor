/**
 * Recurring campaigns' occurrences (#815, PRD A-3.5, RFC §9): which days, which instants
 * across a clock change, and how the armed window moves on.
 */

import { describe, expect, it } from "vitest";

import {
  describeRecurrence,
  minGapDays,
  occurrenceDates,
  parseRecurrence,
  recurrenceProblem,
  weekdayOf,
  type Recurrence,
} from "./recurrence-rule";
import { nextOccurrence, occurrencesBetween, rearmed, seriesTimes, upcomingOccurrences, withSkip, type RecurringWindow } from "./recurrence";
import { describeSchedule, dueTransition, neverStarts, parseSchedule } from "./window";

const NY = "America/New_York";

/** Mondays 09:00-17:00 in New York, from Monday 19 Oct 2026. */
const mondays = (over: Partial<Recurrence> = {}): Recurrence => ({
  freq: "WEEKLY",
  byDay: ["MO"],
  times: { firstDate: "2026-10-19", start: "09:00", end: "17:00", endDays: 0 },
  ...over,
});

const windowFor = (rule: Recurrence, startAt: string, endAt: string): RecurringWindow => ({
  kind: "window",
  startAt,
  endAt,
  revertBufferMinutes: 5,
  zone: NY,
  recurrence: rule,
});

describe("the rule (#815)", () => {
  it("reads only a whole rule, and nothing it cannot run", () => {
    expect(parseRecurrence(mondays())).toEqual(mondays());
    expect(parseRecurrence({ ...mondays(), byDay: [] })).toBeUndefined();
    expect(parseRecurrence({ ...mondays(), freq: "YEARLY" })).toBeUndefined();
    expect(parseRecurrence({ freq: "MONTHLY", byMonthDay: 32, times: mondays().times })).toBeUndefined();
    expect(parseRecurrence({ freq: "INTERVAL", intervalDays: 0, times: mondays().times })).toBeUndefined();
    expect(parseRecurrence({ ...mondays(), times: { ...mondays().times, start: "9am" } })).toBeUndefined();
    // A repeating window always ends; one without an end is a window, not a series.
    const stored = { kind: "window", startAt: "2026-10-19T13:00:00.000Z", recurrence: mondays() };
    expect(parseSchedule(stored)).not.toHaveProperty("recurrence");
    expect(parseSchedule({ ...stored, endAt: "2026-10-19T21:00:00.000Z" })).toMatchObject({ recurrence: mondays() });
  });

  it("starts on the chosen weekdays, never before the first or after the last", () => {
    expect(weekdayOf("2026-10-19")).toBe("MO");
    const rule = mondays({ byDay: ["MO", "FR"], until: "2026-11-02" });
    expect(occurrenceDates(rule, "2026-10-01", "2026-12-31")).toEqual(["2026-10-19", "2026-10-23", "2026-10-26", "2026-10-30", "2026-11-02"]);
  });

  it("runs a monthly sale on the month's last day when it is shorter", () => {
    const rule: Recurrence = { freq: "MONTHLY", byMonthDay: 31, times: { ...mondays().times, firstDate: "2027-01-31" } };
    expect(occurrenceDates(rule, "2027-01-01", "2027-05-31")).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
  });

  it("counts every N days from the first", () => {
    const rule: Recurrence = { freq: "INTERVAL", intervalDays: 10, times: mondays().times };
    expect(occurrenceDates(rule, "2026-10-25", "2026-11-20")).toEqual(["2026-10-29", "2026-11-08", "2026-11-18"]);
  });

  it("refuses occurrences that would overlap, said in the editor's words", () => {
    expect(minGapDays({ freq: "WEEKLY", byDay: ["MO", "FR"] })).toBe(3);
    expect(minGapDays({ freq: "WEEKLY", byDay: ["SU"] })).toBe(7);
    expect(recurrenceProblem(mondays())).toBeNull();
    const twoDaySale = mondays({ byDay: ["MO", "TU"], times: { ...mondays().times, endDays: 1, end: "10:00" } });
    expect(recurrenceProblem(twoDaySale)).toMatch(/longer than the day between one start and the next/);
    expect(recurrenceProblem(mondays({ until: "2026-10-01" }))).toMatch(/before the first sale/);
  });

  it("says itself in a sentence", () => {
    const date = (d: string) => d;
    expect(describeRecurrence(mondays({ byDay: ["MO", "WE", "FR"], until: "2026-12-31" }), date)).toBe(
      "Repeats every Monday, Wednesday and Friday, until 2026-12-31.",
    );
    expect(describeRecurrence({ freq: "MONTHLY", byMonthDay: 31, times: mondays().times }, date)).toBe(
      "Repeats on the 31st of every month (the last day, in a shorter month).",
    );
    expect(describeRecurrence({ freq: "INTERVAL", intervalDays: 1, times: mondays().times }, date)).toBe("Repeats every day.");
  });
});

describe("occurrences as instants", () => {
  it("keeps 09:00-17:00 on the clock across the change back to standard time", () => {
    // New York leaves daylight time on Sunday 1 Nov 2026: 09:00 is 13:00Z before, 14:00Z after.
    const schedule = windowFor(mondays(), "2026-10-26T13:00:00.000Z", "2026-10-26T21:00:00.000Z");
    expect(occurrencesBetween(schedule, "UTC", new Date("2026-10-20T00:00:00Z"), new Date("2026-11-10T00:00:00Z"))).toEqual([
      { startAt: "2026-10-26T13:00:00.000Z", endAt: "2026-10-26T21:00:00.000Z", skipped: false },
      { startAt: "2026-11-02T14:00:00.000Z", endAt: "2026-11-02T22:00:00.000Z", skipped: false },
      { startAt: "2026-11-09T14:00:00.000Z", endAt: "2026-11-09T22:00:00.000Z", skipped: false },
    ]);
  });

  it("moves a time the clocks skip forward by the jump, as a typed one is", () => {
    // 02:30 on Sunday 14 Mar 2027 does not happen in New York: 02:00 becomes 03:00.
    const rule: Recurrence = { freq: "WEEKLY", byDay: ["SU"], times: { firstDate: "2027-03-07", start: "02:30", end: "04:00", endDays: 0 } };
    const schedule = windowFor(rule, "2027-03-07T07:30:00.000Z", "2027-03-07T09:00:00.000Z");
    const [, onTheChange] = occurrencesBetween(schedule, "UTC", new Date("2027-03-07T00:00:00Z"), new Date("2027-03-15T00:00:00Z"));
    expect(onTheChange?.startAt).toBe("2027-03-14T07:30:00.000Z"); // 03:30 EDT
  });

  it("takes the clock times of a typed first window", () => {
    expect(seriesTimes("2026-10-19T13:00:00.000Z", "2026-10-20T03:30:00.000Z", NY)).toEqual({
      firstDate: "2026-10-19",
      start: "09:00",
      end: "23:30",
      endDays: 0,
    });
  });
});

describe("moving on from one occurrence to the next", () => {
  const first = windowFor(mondays(), "2026-10-19T13:00:00.000Z", "2026-10-19T21:00:00.000Z");

  it("arms the occurrence after the one it held, whatever time it is", () => {
    // Ended by hand at noon: this Monday's sale was the one ended, so next Monday's is armed,
    // not this one again.
    const noon = new Date("2026-10-19T16:00:00Z");
    expect(rearmed(first, "UTC", noon)).toMatchObject({ startAt: "2026-10-26T13:00:00.000Z", endAt: "2026-10-26T21:00:00.000Z" });
    // The armed window is a window like any other: due on Monday morning, reverting by evening.
    const next = rearmed(first, "UTC", noon)!;
    expect(dueTransition({ schedule: next, status: "SCHEDULED" }, new Date("2026-10-26T13:00:30Z"))).toBe("apply");
    expect(dueTransition({ schedule: next, status: "ACTIVE" }, new Date("2026-10-26T20:56:00Z"))).toBe("revert");
  });

  it("passes over occurrences whose window has already closed, and ends with the series", () => {
    // Down for a week and a half: the next one it can still run is on 2 Nov.
    expect(rearmed(first, "UTC", new Date("2026-10-28T00:00:00Z"))?.startAt).toBe("2026-11-02T14:00:00.000Z");
    const last = windowFor(mondays({ until: "2026-10-19" }), first.startAt, first.endAt);
    expect(rearmed(last, "UTC", new Date("2026-10-19T22:00:00Z"))).toBeNull();
  });

  it("skips the armed occurrence by moving to the next, and puts it back when the skip is undone", () => {
    const sunday = new Date("2026-10-25T12:00:00Z");
    const armed = windowFor(mondays(), "2026-10-26T13:00:00.000Z", "2026-10-26T21:00:00.000Z");
    const skipped = withSkip(armed, "UTC", armed.startAt, true, sunday)!;
    expect(skipped.startAt).toBe("2026-11-02T14:00:00.000Z");
    expect(skipped.recurrence.skip).toEqual(["2026-10-26T13:00:00.000Z"]);
    expect(upcomingOccurrences(skipped, "UTC", sunday).slice(0, 2).map((o) => [o.startAt, o.skipped])).toEqual([
      ["2026-10-26T13:00:00.000Z", true],
      ["2026-11-02T14:00:00.000Z", false],
    ]);

    const restored = withSkip(skipped, "UTC", "2026-10-26T13:00:00.000Z", false, sunday)!;
    expect(restored.startAt).toBe("2026-10-26T13:00:00.000Z");
    expect(restored.recurrence.skip).toEqual([]);
  });

  it("finds a next occurrence a long way off", () => {
    const yearly: Recurrence = { freq: "INTERVAL", intervalDays: 300, times: mondays().times };
    const schedule = windowFor(yearly, "2026-10-19T13:00:00.000Z", "2026-10-19T21:00:00.000Z");
    expect(nextOccurrence(schedule, "UTC", new Date(schedule.startAt), new Date("2026-10-20T00:00:00Z"))?.startAt).toBe(
      "2027-08-15T13:00:00.000Z",
    );
  });
});

describe("what the campaign page says about a repeating schedule", () => {
  const armed = windowFor(mondays({ until: "2026-12-28" }), "2026-10-26T13:00:00.000Z", "2026-10-26T21:00:00.000Z");

  it("names the rule, then the occurrence it is armed for", () => {
    const text = describeSchedule(armed, NY, "SCHEDULED", new Date("2026-10-25T12:00:00Z"));
    expect(text).toMatch(/^Repeats every Monday, until 28 Dec 2026\. Next occurrence: Starts 26 Oct 2026, 09:00, reverts 26 Oct 2026, 17:00 \(America\/New_York\)\./);
    expect(describeSchedule(armed, NY, "ACTIVE", new Date("2026-10-26T14:00:00Z"))).toContain("This occurrence: Starts");
    expect(describeSchedule(armed, NY, "COMPLETED")).toContain("the next is armed within a minute");
  });

  it("never says a repeating campaign will not start: a closed occurrence moves on", () => {
    expect(neverStarts(armed, new Date("2026-10-27T00:00:00Z"), NY)).toBeNull();
  });
});

