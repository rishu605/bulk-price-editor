/**
 * A recurring campaign's rule (#815, PRD A-3.5, RFC §9): the constrained RRULE subset the RFC
 * names -- weekly on chosen days, monthly on a day of the month, or every N days -- with an
 * optional last day and occurrences the merchant chose to skip.
 *
 * Pure and zone-free: everything here is about local calendar dates, "YYYY-MM-DD" in the
 * store's zone, and wall-clock times. Turning an occurrence into instants, where the clocks
 * change, is `recurrence.ts`'s, through the same conversion a typed window uses.
 *
 * How a recurring campaign is stored: its window's `startAt`/`endAt` are the occurrence it is
 * armed for, so every rule about a window -- when it is due, its run keys, ending late, the
 * calendar -- applies to the occurrence unchanged. `times` says what every occurrence looks
 * like on the clock, as the merchant typed the first one, and the scheduler re-arms the window
 * with the next occurrence after each one finishes.
 */

export type Weekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

/** Monday first, as the editor lists them. */
export const WEEKDAYS: readonly Weekday[] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];

const WEEKDAY_NAMES: Record<Weekday, string> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
};

export type Frequency = "WEEKLY" | "MONTHLY" | "INTERVAL";

/** What every occurrence looks like on the clock, from the first one as it was typed. */
export interface SeriesTimes {
  /** The first occurrence's local start date. Nothing occurs before it. */
  firstDate: string;
  /** Local start time, "HH:MM". */
  start: string;
  /** Local end time, "HH:MM". */
  end: string;
  /** How many days after its start date an occurrence ends: 0 for the same day. */
  endDays: number;
}

export interface Recurrence {
  freq: Frequency;
  /** WEEKLY: the days it starts on, at least one. */
  byDay?: Weekday[];
  /** MONTHLY: the day of the month it starts on, 1-31; the month's last day when it has fewer. */
  byMonthDay?: number;
  /** INTERVAL: the days from one start to the next, 1-366. */
  intervalDays?: number;
  /** The last local date an occurrence may start on. Absent repeats until the campaign is unscheduled. */
  until?: string;
  /** Starts of occurrences the merchant chose to skip, as UTC instants. */
  skip?: string[];
  times: SeriesTimes;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The rule as stored, or undefined for anything that is not one: no rule is safer than a guessed one. */
export function parseRecurrence(raw: unknown): Recurrence | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const times = value.times as Record<string, unknown> | undefined;
  if (
    !times ||
    typeof times.firstDate !== "string" ||
    !DATE.test(times.firstDate) ||
    typeof times.start !== "string" ||
    !TIME.test(times.start) ||
    typeof times.end !== "string" ||
    !TIME.test(times.end) ||
    !Number.isInteger(times.endDays) ||
    (times.endDays as number) < 0
  ) {
    return undefined;
  }
  const base = {
    times: { firstDate: times.firstDate, start: times.start, end: times.end, endDays: times.endDays as number },
    ...(typeof value.until === "string" && DATE.test(value.until) ? { until: value.until } : {}),
    ...(Array.isArray(value.skip)
      ? { skip: value.skip.filter((at): at is string => typeof at === "string" && !Number.isNaN(Date.parse(at))) }
      : {}),
  };

  switch (value.freq) {
    case "WEEKLY": {
      const days = Array.isArray(value.byDay) ? WEEKDAYS.filter((day) => (value.byDay as unknown[]).includes(day)) : [];
      return days.length > 0 ? { freq: "WEEKLY", byDay: days, ...base } : undefined;
    }
    case "MONTHLY": {
      const day = Number(value.byMonthDay);
      return Number.isInteger(day) && day >= 1 && day <= 31 ? { freq: "MONTHLY", byMonthDay: day, ...base } : undefined;
    }
    case "INTERVAL": {
      const days = Number(value.intervalDays);
      return Number.isInteger(days) && days >= 1 && days <= 366 ? { freq: "INTERVAL", intervalDays: days, ...base } : undefined;
    }
    default:
      return undefined;
  }
}

// ----------------------------------------------------------------- calendar dates

/** Days since the epoch for a local date, so dates subtract and compare as integers. */
export function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function dateOfDay(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return dateOfDay(dayNumber(date) + days);
}

export function weekdayOf(date: string): Weekday {
  // 1 Jan 1970 was a Thursday.
  return WEEKDAYS[(((dayNumber(date) + 3) % 7) + 7) % 7]!;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * The local dates occurrences start on, from `from` to `to` inclusive, in order: never before
 * the first occurrence or after `until`. Skipped occurrences are included; skipping is about
 * instants, and `recurrence.ts` marks them.
 */
export function occurrenceDates(rule: Recurrence, from: string, to: string): string[] {
  const start = Math.max(dayNumber(from), dayNumber(rule.times.firstDate));
  const end = Math.min(dayNumber(to), rule.until ? dayNumber(rule.until) : Number.POSITIVE_INFINITY);
  const first = dayNumber(rule.times.firstDate);
  const dates: string[] = [];

  for (let day = start; day <= end; day++) {
    const date = dateOfDay(day);
    switch (rule.freq) {
      case "WEEKLY":
        if (rule.byDay!.includes(weekdayOf(date))) dates.push(date);
        break;
      case "MONTHLY": {
        const [y, m, d] = date.split("-").map(Number) as [number, number, number];
        // The 31st is the 30th in April, and the 28th or 29th in February: a monthly sale on
        // the last day of the month still runs every month.
        if (d === Math.min(rule.byMonthDay!, daysInMonth(y, m))) dates.push(date);
        break;
      }
      case "INTERVAL":
        if ((day - first) % rule.intervalDays! === 0) dates.push(date);
        break;
    }
  }
  return dates;
}

/**
 * The fewest days between two occurrences' starts, which an occurrence must end within: two
 * occurrences on the storefront at once would be one sale with two ends.
 */
export function minGapDays(rule: Pick<Recurrence, "freq" | "byDay" | "intervalDays">): number {
  switch (rule.freq) {
    case "INTERVAL":
      return rule.intervalDays ?? 1;
    case "MONTHLY":
      return 28;
    case "WEEKLY": {
      const indexes = WEEKDAYS.map((day, index) => (rule.byDay?.includes(day) ? index : -1)).filter((index) => index >= 0);
      if (indexes.length <= 1) return 7;
      return Math.min(...indexes.map((index, i) => ((indexes[(i + 1) % indexes.length]! - index + 7) % 7) || 7));
    }
  }
}

/** An occurrence's length in minutes on the clock, from its times. */
export function occurrenceMinutes(times: SeriesTimes): number {
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  return times.endDays * 24 * 60 + minutes(times.end) - minutes(times.start);
}

/** Why this rule cannot run, or null when it can. Said in the editor's words. */
export function recurrenceProblem(rule: Recurrence): string | null {
  const length = occurrenceMinutes(rule.times);
  if (length <= 0) return "A repeating sale needs an end after its start.";
  const gap = minGapDays(rule) * 24 * 60;
  if (length >= gap) {
    const days = minGapDays(rule);
    return (
      `Each sale lasts longer than the ${days === 1 ? "day" : `${days} days`} between one start and the next, so two would ` +
      "overlap. Shorten the window, or repeat less often."
    );
  }
  if (rule.until && dayNumber(rule.until) < dayNumber(rule.times.firstDate)) {
    return "The last day to repeat on is before the first sale.";
  }
  return null;
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function ordinal(day: number): string {
  const tens = day % 100;
  if (tens >= 11 && tens <= 13) return `${day}th`;
  return `${day}${{ 1: "st", 2: "nd", 3: "rd" }[day % 10] ?? "th"}`;
}

/** "Repeats every Monday and Friday, until 31 Dec 2026." */
export function describeRecurrence(rule: Recurrence, formatDate: (date: string) => string): string {
  const how =
    rule.freq === "WEEKLY"
      ? `every ${list(rule.byDay!.map((day) => WEEKDAY_NAMES[day]))}`
      : rule.freq === "MONTHLY"
        ? `on the ${ordinal(rule.byMonthDay!)} of every month${rule.byMonthDay! > 28 ? " (the last day, in a shorter month)" : ""}`
        : rule.intervalDays === 1
          ? "every day"
          : `every ${rule.intervalDays} days`;
  return `Repeats ${how}${rule.until ? `, until ${formatDate(rule.until)}` : ""}.`;
}
