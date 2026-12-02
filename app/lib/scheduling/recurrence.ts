/**
 * A recurring campaign's occurrences as instants, and moving its window from one to the next
 * (#815).
 *
 * Each occurrence keeps the wall-clock times of the first, in the zone the window was typed
 * in: a sale every Monday 09:00-17:00 in New York is 09:00-17:00 on both sides of a clock
 * change, which is what the merchant advertised. The conversion is `resolveLocalInput`'s, the
 * one a typed window uses, so a time the clocks skip or repeat on a given day is handled the
 * same way it would have been typed (P3.9).
 *
 * Pure: a schedule and a clock reading in, a schedule out. The scheduler stores what comes back.
 */

import { addDays, dayNumber, occurrenceDates, type Recurrence } from "./recurrence-rule";
import { effectiveBufferMs, resolveLocalInput, utcToLocalInput, type Schedule } from "./window";

/** How far ahead occurrences are listed, and looked for (#152: "materialised 60 days ahead"). */
export const OCCURRENCE_HORIZON_DAYS = 60;

export type Window = Extract<Schedule, { kind: "window" }>;
/** A repeating window always ends: `parseSchedule` reads no rule on a window without an end. */
export type RecurringWindow = Window & { recurrence: Recurrence; endAt: string };

export interface Occurrence {
  startAt: string;
  endAt: string;
  /** The merchant chose to skip this one. */
  skipped: boolean;
}

export function isRecurring(schedule: Schedule): schedule is RecurringWindow {
  return schedule.kind === "window" && schedule.recurrence !== undefined && schedule.endAt !== undefined;
}

/** The zone a recurring window's clock times are in: the one it was typed in, or the store's. */
function zoneOf(schedule: Window, storeZone: string): string {
  return schedule.zone ?? storeZone;
}

/** One occurrence, starting on a local date, as instants. */
export function occurrenceOn(rule: Recurrence, date: string, zone: string): Occurrence | null {
  const start = resolveLocalInput(`${date}T${rule.times.start}`, zone);
  const end = resolveLocalInput(`${addDays(date, rule.times.endDays)}T${rule.times.end}`, zone);
  if (!start || !end) return null;
  return { startAt: start.utc, endAt: end.utc, skipped: (rule.skip ?? []).some((at) => sameInstant(at, start.utc)) };
}

function sameInstant(a: string, b: string): boolean {
  return Date.parse(a) === Date.parse(b);
}

/** Occurrences starting from `from` to `to`, in order, skipped ones included and marked. */
export function occurrencesBetween(schedule: RecurringWindow, storeZone: string, from: Date, to: Date): Occurrence[] {
  const zone = zoneOf(schedule, storeZone);
  // A day either side of the local dates, so no occurrence near midnight is missed by the
  // zone's offset; the instants are filtered exactly below.
  const dates = occurrenceDates(
    schedule.recurrence,
    addDays(utcToLocalInput(from.toISOString(), zone).slice(0, 10), -1),
    addDays(utcToLocalInput(to.toISOString(), zone).slice(0, 10), 1),
  );
  return dates
    .map((date) => occurrenceOn(schedule.recurrence, date, zone))
    .filter((occurrence): occurrence is Occurrence => occurrence !== null)
    .filter((occurrence) => Date.parse(occurrence.startAt) >= from.getTime() && Date.parse(occurrence.startAt) < to.getTime());
}

/** The occurrences from now to the horizon, for the campaign page and the calendar. */
export function upcomingOccurrences(schedule: RecurringWindow, storeZone: string, now: Date): Occurrence[] {
  return occurrencesBetween(schedule, storeZone, new Date(now.getTime() - DAY_MS), new Date(now.getTime() + OCCURRENCE_HORIZON_DAYS * DAY_MS))
    .filter((occurrence) => revertAt(schedule, occurrence) > now.getTime());
}

const DAY_MS = 24 * 60 * 60_000;

/** When an occurrence's revert begins: its end less the window's buffer, as for any window. */
function revertAt(schedule: Window, occurrence: Occurrence): number {
  return Date.parse(occurrence.endAt) - effectiveBufferMs({ ...schedule, startAt: occurrence.startAt, endAt: occurrence.endAt });
}

/**
 * The first occurrence not skipped that starts after `after` and whose revert is still ahead
 * of `now`, or null when the series has none left. Searched a horizon at a time, so a rule
 * whose next date is a year off still finds it.
 */
export function nextOccurrence(schedule: RecurringWindow, storeZone: string, after: Date, now: Date): Occurrence | null {
  const until = schedule.recurrence.until ? dayNumber(schedule.recurrence.until) : null;
  let from = new Date(after.getTime() + 1);
  for (let windows = 0; windows < 8; windows++) {
    const to = new Date(from.getTime() + OCCURRENCE_HORIZON_DAYS * DAY_MS);
    const found = occurrencesBetween(schedule, storeZone, from, to).find(
      (occurrence) => !occurrence.skipped && revertAt(schedule, occurrence) > now.getTime(),
    );
    if (found) return found;
    if (until !== null && to.getTime() > Date.parse(`${schedule.recurrence.until}T23:59:59Z`) + DAY_MS) return null;
    from = to;
  }
  return null;
}

/**
 * The window armed for the occurrence after the one it holds, or null when the series is over.
 *
 * After the one it holds, not after now: a merchant who ended this week's sale by hand meant
 * this week's, and re-arming for "the occurrence now" would start it again at the next tick.
 */
export function rearmed(schedule: RecurringWindow, storeZone: string, now: Date): RecurringWindow | null {
  const next = nextOccurrence(schedule, storeZone, new Date(schedule.startAt), now);
  return next ? { ...schedule, startAt: next.startAt, endAt: next.endAt, clockNotes: undefined } : null;
}

/**
 * Skips one occurrence, or undoes the skip, by its start. Skipping the one the window is armed
 * for moves the window to the next; undoing a skip of one still ahead and earlier than the armed
 * one moves it back.
 */
export function withSkip(
  schedule: RecurringWindow,
  storeZone: string,
  startAt: string,
  skip: boolean,
  now: Date,
): RecurringWindow | null {
  const skips = (schedule.recurrence.skip ?? []).filter((at) => !sameInstant(at, startAt));
  const recurrence = { ...schedule.recurrence, skip: skip ? [...skips, new Date(startAt).toISOString()] : skips };
  const updated: RecurringWindow = { ...schedule, recurrence };

  if (skip && sameInstant(schedule.startAt, startAt)) return rearmed(updated, storeZone, now);
  if (!skip && Date.parse(startAt) < Date.parse(schedule.startAt) && Date.parse(startAt) > now.getTime()) {
    const occurrence = occurrencesBetween(updated, storeZone, new Date(Date.parse(startAt) - 1), new Date(Date.parse(startAt) + 1))[0];
    if (occurrence) return { ...updated, startAt: occurrence.startAt, endAt: occurrence.endAt, clockNotes: undefined };
  }
  return updated;
}

/** The series' clock times from a typed first window, in the zone it was typed in. */
export function seriesTimes(startAt: string, endAt: string, zone: string): Recurrence["times"] {
  const start = utcToLocalInput(startAt, zone);
  const end = utcToLocalInput(endAt, zone);
  return {
    firstDate: start.slice(0, 10),
    start: start.slice(11, 16),
    end: end.slice(11, 16),
    endDays: dayNumber(end.slice(0, 10)) - dayNumber(start.slice(0, 10)),
  };
}
