import { describe, expect, it } from "vitest";

import { recurrenceFromFields } from "./recurrence-input";

/** Tuesday 20 Oct 2026, 09:00-17:00 in New York. */
const tuesday = { startUtc: "2026-10-20T13:00:00.000Z", endUtc: "2026-10-20T21:00:00.000Z", zone: "America/New_York" };

describe("the editor's Repeats fields (#815)", () => {
  it("reads no rule for a sale that doesn't repeat", () => {
    expect(recurrenceFromFields({ repeat: "" }, tuesday)).toEqual({});
  });

  it("takes the first sale's times, and its day when no day is ticked", () => {
    expect(recurrenceFromFields({ repeat: "weekly" }, tuesday)).toEqual({
      recurrence: { freq: "WEEKLY", byDay: ["TU"], times: { firstDate: "2026-10-20", start: "09:00", end: "17:00", endDays: 0 } },
    });
    expect(recurrenceFromFields({ repeat: "monthly", until: "2027-03-31" }, tuesday).recurrence).toMatchObject({ freq: "MONTHLY", byMonthDay: 20, until: "2027-03-31" });
    expect(recurrenceFromFields({ repeat: "interval", every: "10" }, tuesday).recurrence).toMatchObject({ freq: "INTERVAL", intervalDays: 10 });
  });

  it("refuses a rule that disagrees with the first sale, saying what to change", () => {
    expect(recurrenceFromFields({ repeat: "weekly", days: ["MO", "FR"] }, tuesday).problem).toBe(
      "The first sale is on a Tuesday, but it repeats on Monday, Friday. Tick Tuesday too, or start the first sale on one of those days.",
    );
    expect(recurrenceFromFields({ repeat: "weekly" }, { ...tuesday, endUtc: null }).problem).toMatch(/needs an end/);
    expect(recurrenceFromFields({ repeat: "interval", every: "0" }, tuesday).problem).toMatch(/whole number from 1 to 366/);
    expect(recurrenceFromFields({ repeat: "weekly", until: "next year" }, tuesday).problem).toMatch(/must be a date/);
    // Eight hours every day is fine; thirty hours every day is two sales at once.
    const long = { ...tuesday, endUtc: "2026-10-21T23:00:00.000Z" };
    expect(recurrenceFromFields({ repeat: "interval", every: "1" }, long).problem).toMatch(/overlap/);
  });
});
