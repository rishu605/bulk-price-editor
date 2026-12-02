/**
 * A recurring campaign's next occurrences as its page lists them (#815): each one's dates in
 * the store's zone, whether it is skipped, and which the campaign is armed for.
 */

import { formatScheduleInstant, type Schedule } from "./window";
import { isRecurring, upcomingOccurrences } from "./recurrence";

export interface OccurrenceRow {
  /** The occurrence's start, as the skip form posts it back. */
  startAt: string;
  /** "26 Oct 2026, 09:00 to 26 Oct 2026, 17:00". */
  when: string;
  skipped: boolean;
  /** The one the campaign's window holds: running now, or next to start. */
  armed: boolean;
}

/** Null for a campaign that does not repeat. */
export function occurrenceRows(schedule: Schedule, timeZone: string, now: Date = new Date()): OccurrenceRow[] | null {
  if (!isRecurring(schedule)) return null;
  return upcomingOccurrences(schedule, timeZone, now).map((occurrence) => ({
    startAt: occurrence.startAt,
    when: `${formatScheduleInstant(occurrence.startAt, timeZone)} to ${formatScheduleInstant(occurrence.endAt, timeZone)}`,
    skipped: occurrence.skipped,
    armed: Date.parse(occurrence.startAt) === Date.parse(schedule.startAt),
  }));
}
