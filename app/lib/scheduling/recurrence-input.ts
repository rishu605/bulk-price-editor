/**
 * The editor's "Repeats" fields, read into a rule (#815), or refused with what to change.
 *
 * The first occurrence is the window typed above them, so the rule must agree with it: a sale
 * typed for a Tuesday that repeats on Mondays and Fridays would run once on a day the rule
 * never names. The monthly day is the first sale's, so there is nothing to disagree about.
 */

import { recurrenceProblem, WEEKDAYS, weekdayOf, type Recurrence, type Weekday } from "./recurrence-rule";
import { seriesTimes } from "./recurrence";

/** The fields as the forms post them. */
export interface RecurrenceFields {
  /** "", "weekly", "monthly" or "interval". */
  repeat?: string | null;
  /** WEEKLY: the ticked days, "MO".."SU". */
  days?: readonly string[];
  /** INTERVAL: every how many days. */
  every?: string | null;
  /** The last date one may start on, "YYYY-MM-DD", or blank. */
  until?: string | null;
}

const DAY_NAMES: Record<Weekday, string> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
};

/**
 * The rule the fields describe for a window typed from `startUtc` to `endUtc` in `zone`:
 * nothing for a sale that does not repeat, the rule, or why it cannot be one.
 */
export function recurrenceFromFields(
  fields: RecurrenceFields,
  window: { startUtc: string | null; endUtc: string | null; zone: string },
): { recurrence?: Recurrence; problem?: string } {
  const repeat = String(fields.repeat ?? "").trim();
  if (!repeat || repeat === "none") return {};
  if (!window.startUtc) return { problem: "A repeating sale needs a start: the first sale is the one typed above." };
  if (!window.endUtc) return { problem: "A repeating sale needs an end, so each one knows when to stop. Add an end date and time." };

  const times = seriesTimes(window.startUtc, window.endUtc, window.zone);
  const until = String(fields.until ?? "").trim();
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) return { problem: "“Repeat until” must be a date, or blank to keep repeating." };
  const base = { times, ...(until ? { until } : {}) };
  let recurrence: Recurrence;

  switch (repeat) {
    case "weekly": {
      const ticked = WEEKDAYS.filter((day) => (fields.days ?? []).includes(day));
      const first = weekdayOf(times.firstDate);
      const days = ticked.length === 0 ? [first] : ticked;
      if (!days.includes(first)) {
        return {
          problem:
            `The first sale is on a ${DAY_NAMES[first]}, but it repeats on ${days.map((day) => DAY_NAMES[day]).join(", ")}. ` +
            `Tick ${DAY_NAMES[first]} too, or start the first sale on one of those days.`,
        };
      }
      recurrence = { freq: "WEEKLY", byDay: days, ...base };
      break;
    }
    case "monthly":
      recurrence = { freq: "MONTHLY", byMonthDay: Number(times.firstDate.slice(8, 10)), ...base };
      break;
    case "interval": {
      const every = Number(String(fields.every ?? "").trim());
      if (!Number.isInteger(every) || every < 1 || every > 366) {
        return { problem: "“Every how many days” must be a whole number from 1 to 366." };
      }
      recurrence = { freq: "INTERVAL", intervalDays: every, ...base };
      break;
    }
    default:
      return { problem: "Choose how it repeats, or that it doesn't." };
  }

  const problem = recurrenceProblem(recurrence);
  return problem ? { problem } : { recurrence };
}
