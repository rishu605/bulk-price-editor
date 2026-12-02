/**
 * Deciding what a scheduled campaign owes right now.
 *
 * Pure: it takes a schedule, a status and a clock reading, and returns the
 * transition due. No database, no `Date.now()` inside — so every timing rule below
 * is testable without waiting for real time to pass.
 *
 * The rule that makes the whole thing self-healing: **due means `at <= now`, never
 * `at === now`**. A tick that is missed — a deploy, a restart, a slow queue — is
 * caught by the next one, because the campaign is still past its start time.
 * Equality checks silently drop any campaign whose moment fell in the gap.
 */

import { countOf, formatDay, formatWhen } from "../format/display";
import { describeRecurrence, parseRecurrence, type Recurrence } from "./recurrence-rule";

export type Schedule =
  | { kind: "manual" }
  | {
      kind: "window";
      /** ISO 8601, always UTC. The UI renders it in the store's zone. */
      startAt: string;
      /** Absent means "runs until reverted by hand". */
      endAt?: string;
      /**
       * Minutes before `endAt` to begin reverting. A deep bulk queue can take
       * minutes, and starting exactly at the end leaves sale prices live past the
       * window the merchant advertised.
       */
      revertBufferMinutes?: number;
      /**
       * Sentences about a typed time the clocks skipped or repeated, and what was
       * scheduled instead. Written once, when the times are converted, because the
       * typed time is not recoverable from the UTC instant afterwards.
       */
      clockNotes?: string[];
      /**
       * The zone the times were typed in, as Shopify had it then (#799).
       *
       * The instants above cannot say it, and the store's zone can change after they were
       * set: the merchant moves it in Shopify, or, before #799, the first sync replaced the
       * UTC the editor had been using. Kept so a campaign set for 09:00 can say it now
       * starts at 04:00, and so "keep 09:00" has something to mean. Absent on campaigns
       * saved before it was recorded; `recordShopTimezone` fills those in when it can.
       */
      zone?: string;
      /**
       * Repeats (#815): the rule, and what every occurrence looks like on the clock. The window
       * above is then the occurrence the campaign is armed for, and the scheduler moves it to
       * the next once that one has finished (`recurrence.ts`). A repeating window always has an
       * end; one without is not read as repeating.
       */
      recurrence?: Recurrence;
      /**
       * Start early (#829, opt-in): begin applying this many minutes before `startAt`, so a
       * large campaign's prices are live at the time advertised rather than when its apply
       * finishes. From the store's own run rate when it was set (`applyLeadMinutes` in
       * `run-estimate.ts`); `startEarly` without it is the choice made before there was a run
       * to measure, which starts on time.
       */
      startEarly?: boolean;
      applyLeadMinutes?: number;
    };

export const DEFAULT_REVERT_BUFFER_MINUTES = 5;

export type Transition = "apply" | "revert";

/** Campaign statuses this module reasons about. */
export type SchedulableStatus =
  | "DRAFT"
  | "SCHEDULED"
  | "APPLYING"
  | "ACTIVE"
  | "REVERTING"
  | "COMPLETED"
  | "PARTIAL"
  | "HELD"
  | "CANCELLED";

export interface ScheduleState {
  schedule: Schedule;
  status: SchedulableStatus;
}

export function parseSchedule(raw: unknown): Schedule {
  const value = (raw ?? {}) as Record<string, unknown>;
  if (value.kind !== "window") return { kind: "manual" };

  const startAt = typeof value.startAt === "string" ? value.startAt : null;
  // A window with no valid start cannot be acted on; treating it as manual is
  // safer than inventing a start time and applying prices unexpectedly.
  if (!startAt || Number.isNaN(Date.parse(startAt))) return { kind: "manual" };

  const endAt =
    typeof value.endAt === "string" && !Number.isNaN(Date.parse(value.endAt))
      ? value.endAt
      : undefined;

  const buffer = Number(value.revertBufferMinutes);
  const clockNotes = Array.isArray(value.clockNotes)
    ? value.clockNotes.filter((note): note is string => typeof note === "string")
    : [];

  return {
    kind: "window",
    startAt,
    endAt,
    revertBufferMinutes: Number.isFinite(buffer) && buffer >= 0
      ? buffer
      : DEFAULT_REVERT_BUFFER_MINUTES,
    ...(clockNotes.length > 0 ? { clockNotes } : {}),
    ...(typeof value.zone === "string" && value.zone ? { zone: value.zone } : {}),
    ...(endAt && parseRecurrence(value.recurrence) ? { recurrence: parseRecurrence(value.recurrence) } : {}),
    ...(value.startEarly === true ? { startEarly: true } : {}),
    ...(value.startEarly === true && Number.isInteger(value.applyLeadMinutes) && (value.applyLeadMinutes as number) > 0
      ? { applyLeadMinutes: value.applyLeadMinutes as number }
      : {}),
  };
}

/**
 * The transition due for a campaign, or `null` if nothing is owed.
 *
 * Revert is checked before apply. A campaign whose whole window has already passed
 * — created late, or resumed after a long outage — must revert rather than apply,
 * or it would put a finished sale live.
 */
export function dueTransition(state: ScheduleState, now: Date): Transition | null {
  const { schedule, status } = state;
  if (schedule.kind !== "window") return null;

  const start = Date.parse(schedule.startAt);
  const revertAt = revertMoment(schedule);
  const millis = now.getTime();

  const pastRevert = revertAt !== null && millis >= revertAt;

  if (pastRevert) {
    // Only something currently live needs reverting. A campaign that never applied
    // has nothing to undo, and re-reverting a completed one would be a no-op run.
    //
    // HELD is live: a price edit stopped the campaign *writing*, not its prices being on
    // the storefront, so its end still comes. Skipping it left a sale running past its end
    // date for as long as one drift event went unresolved (#756).
    return status === "ACTIVE" || status === "PARTIAL" || status === "HELD" ? "revert" : null;
  }

  // Brought forward by its lead when it starts early (#829); its run key is still its start.
  if (millis >= start - (schedule.applyLeadMinutes ?? 0) * 60_000) {
    return status === "SCHEDULED" ? "apply" : null;
  }

  return null;
}

/**
 * When reverting is due to begin, in epoch milliseconds: the window's end less its buffer.
 * Null for a manual campaign or a window with no end, which nothing reverts on its own.
 */
export function revertMoment(schedule: Schedule): number | null {
  if (schedule.kind !== "window" || !schedule.endAt) return null;
  return Date.parse(schedule.endAt) - effectiveBufferMs(schedule);
}

/**
 * Why a scheduled campaign will never start on its own, or null when it will (#824).
 *
 * `dueTransition` checks the revert moment first, and a SCHEDULED campaign has nothing to
 * revert, so once that moment has come -- or when it comes before the start -- every tick
 * answers "nothing owed", for ever. The campaign sat at Scheduled, "Waiting for its start
 * time", and the sale never happened. #883 refuses such a window when one is saved; this is
 * for the ones saved before it, and for a window that closed while the scheduler was down.
 */
export function neverStarts(schedule: Schedule, now: Date, timeZone: string): string | null {
  if (schedule.kind !== "window" || !schedule.endAt) return null;
  // A repeating one whose occurrence closed unapplied moves on to the next (#815).
  if (schedule.recurrence) return null;
  const start = Date.parse(schedule.startAt);
  const end = Date.parse(schedule.endAt);
  if (end <= start) return "Its end is not after its start, so it will never be applied.";
  if (now.getTime() >= end - effectiveBufferMs(schedule)) {
    return `Its window ended ${formatScheduleInstant(schedule.endAt, timeZone)} before it was applied, so it will never be applied on its own.`;
  }
  return null;
}

/**
 * The revert buffer actually used, capped at half the window.
 *
 * A buffer longer than the window would put the revert moment before the start,
 * so the campaign would never apply -- it would go straight from scheduled to
 * nothing, with no error and no prices changed. Capping keeps a short window
 * usable; `scheduleWarnings` tells the merchant when the cap kicked in.
 */
export function effectiveBufferMs(schedule: Extract<Schedule, { kind: "window" }>): number {
  const requested = (schedule.revertBufferMinutes ?? DEFAULT_REVERT_BUFFER_MINUTES) * 60_000;
  if (!schedule.endAt) return requested;

  const duration = Date.parse(schedule.endAt) - Date.parse(schedule.startAt);
  if (!Number.isFinite(duration) || duration <= 0) return 0;

  return Math.min(requested, Math.floor(duration / 2));
}

/** Problems worth telling the merchant about before they schedule something. */
export function scheduleWarnings(schedule: Schedule): string[] {
  if (schedule.kind !== "window") return [];

  const warnings: string[] = [...(schedule.clockNotes ?? [])];
  const start = Date.parse(schedule.startAt);

  if (schedule.endAt) {
    const end = Date.parse(schedule.endAt);

    if (end <= start) {
      warnings.push("The end is not after the start, so this campaign will never apply.");
    } else {
      const requested =
        (schedule.revertBufferMinutes ?? DEFAULT_REVERT_BUFFER_MINUTES) * 60_000;
      const duration = end - start;

      // Warn exactly when capping kicks in, which is when the buffer would eat more
      // than half the window -- not only when it exceeds the whole window. A
      // 60-second buffer on a 65-second window leaves five seconds to apply, which
      // is just as broken and would otherwise pass silently.
      if (requested > duration / 2) {
        warnings.push(
          `The revert buffer is longer than half the window, so there would be almost ` +
            `no time to apply prices before reverting them. It has been capped at ` +
            `${countOf(Math.max(1, Math.round(duration / 2 / 60_000)), "minute")}.`,
        );
      }
      if (duration < 5 * 60_000) {
        warnings.push(
          "This window is under five minutes. The scheduler checks every 30 seconds, " +
            "and a busy bulk queue can take longer than that to apply prices.",
        );
      }
    }
  }

  return warnings;
}

/** True when the window has closed, whether or not anything was applied. */
export function windowClosed(schedule: Schedule, now: Date): boolean {
  if (schedule.kind !== "window" || !schedule.endAt) return false;
  return now.getTime() >= Date.parse(schedule.endAt);
}

/**
 * Whether applying this campaign by hand now runs it with no end, its window cleared (#1146).
 *
 * Kept, a window whose end has passed is due the moment the apply finishes: `dueTransition`
 * reverts any live campaign past its end, as it must for a sale the scheduler itself started
 * late (#829). "QA · 1h session", scheduled 25 Sep 13:00-13:20 and completed then, was applied
 * by hand on 30 Oct and reverted at "scheduled end" a minute later. So a hand apply that starts
 * a sale -- from a draft, a schedule, or a finished run -- takes the dates away, as Unschedule
 * does (#760). One whose end is still ahead keeps it: applying inside the window, or before
 * it, still ends on schedule. A live campaign's end is the sale's already on the storefront,
 * and pressing Apply on it again does not move it.
 */
export function handApplyClearsWindow(schedule: Schedule, status: SchedulableStatus, now: Date): boolean {
  return (status === "DRAFT" || status === "SCHEDULED" || status === "COMPLETED") && windowClosed(schedule, now);
}

/** What applying does with a window that has ended, said before the press (#1146). */
const RUNS_WITH_NO_END =
  "applying it now runs it by hand with no end: its old dates are cleared, and it runs until you revert it.";

/**
 * Human summary of a schedule, rendered in the store's zone.
 *
 * The zone is always shown. A merchant reading "starts at 09:00" needs to know
 * whose nine o'clock, and a campaign that goes live at the wrong hour is a real
 * cost.
 */
/**
 * An instant as the schedule sentences write it, in the store's zone: "27 Nov 2026, 09:00".
 * The same string as every other timestamp on the page (#688), so a schedule and the run
 * history under it can't disagree about the month or the clock.
 */
export function formatScheduleInstant(iso: string, timeZone: string): string {
  return formatWhen(iso, timeZone);
}

/** When a window ends, as the page writes it, or undefined for one with no end (#784). */
export function windowEndText(raw: unknown, timeZone: string): string | undefined {
  const schedule = parseSchedule(raw);
  return schedule.kind === "window" && schedule.endAt
    ? `${formatScheduleInstant(schedule.endAt, timeZone)} (${timeZone})`
    : undefined;
}

export function describeSchedule(
  schedule: Schedule,
  timeZone: string,
  status?: SchedulableStatus,
  now: Date = new Date(),
): string {
  if (schedule.kind !== "window") return "Runs when you apply it by hand.";

  // Repeating (#815): the rule, then the occurrence it is armed for, said as any window is.
  // Finished is only ever a moment between one occurrence and the next.
  if (schedule.recurrence && status !== "CANCELLED") {
    // A local date names a day, not an instant: midday UTC is that day in every zone's eyes.
    const rule = describeRecurrence(schedule.recurrence, (date) => formatDay(`${date}T12:00:00.000Z`, "UTC"));
    if (status === "COMPLETED") return `${rule} This occurrence has finished; the next is armed within a minute.`;
    const occurrence: Schedule = { ...schedule, recurrence: undefined };
    return `${rule} ${status === "ACTIVE" || status === "PARTIAL" || status === "HELD" || status === "APPLYING" ? "This" : "Next"} occurrence: ${describeSchedule(occurrence, timeZone, status, now)}`;
  }

  const format = (iso: string) => formatScheduleInstant(iso, timeZone);

  // "Starts 6 Oct…" beside a Cancelled badge reads as a sale still coming (#760).
  if (status === "CANCELLED") {
    return `Was to start ${format(schedule.startAt)} (${timeZone}). Cancelled, so it will not run.`;
  }

  // Nor beside a Completed one (#768). "QA · end before start" was applied and reverted
  // by hand days before the start it was set for, and its page went on promising "Starts
  // 30 Sep … Runs until you revert it" -- a run the scheduler, which picks up only
  // scheduled and live campaigns, was never going to make.
  //
  // And what pressing Apply does with its end (#1146): this is the line the Apply dialog
  // restates. It said only that the start was done with, and the end -- five weeks gone on
  // "QA · 1h session" -- reverted the sale a minute after the press.
  const until = schedule.endAt ? ` to ${format(schedule.endAt)}` : "";
  const was = `Was scheduled for ${format(schedule.startAt)}${until} (${timeZone}).`;
  const ended = status !== undefined && handApplyClearsWindow(schedule, status, now);
  if (status === "COMPLETED") {
    const end = !schedule.endAt
      ? ""
      : ended
        ? ` Its window has ended, so ${RUNS_WITH_NO_END}`
        : " Applied by hand now, it keeps that end and reverts on schedule.";
    return `${was} It has finished, so the schedule will not start it again.${end}`;
  }
  // A window that closed before anything applied it (#824), which the scheduler never will.
  if (ended) return `${was} Its window ended before it was applied, so ${RUNS_WITH_NO_END}`;

  const start = `Starts ${format(schedule.startAt)}`;
  if (!schedule.endAt) return `${start} (${timeZone}). Runs until you revert it.${earlyText(schedule)}`;

  // Its revert was due while it is still applying (#1056): it does not begin early, it waits.
  const revertDue = revertMoment(schedule);
  if (status === "APPLYING" && revertDue !== null && now.getTime() >= revertDue) {
    return (
      `${start}, reverts ${format(schedule.endAt)} (${timeZone}). It is still applying, so its revert waits for ` +
      "that to finish and begins as soon as it does."
    );
  }

  const buffer = schedule.revertBufferMinutes ?? DEFAULT_REVERT_BUFFER_MINUTES;
  return (
    `${start}, reverts ${format(schedule.endAt)} (${timeZone}). ` +
    `Reverting begins ${countOf(buffer, "minute")} early so prices are back before the window closes.` +
    earlyText(schedule)
  );
}

/** What Start early does to this window, as the end of the sentence (#829). */
function earlyText(schedule: Extract<Schedule, { kind: "window" }>): string {
  if (!schedule.startEarly) return "";
  return schedule.applyLeadMinutes
    ? ` Applying begins about ${countOf(schedule.applyLeadMinutes, "minute")} before the start, so prices are live by then.`
    : " Start early is on, but this store has no finished runs to measure yet, so it starts at its start time.";
}

/**
 * Converts a datetime-local value, which carries no zone, into UTC for storage.
 *
 * The browser field gives "2026-08-20T09:00" meaning nine o'clock in the store's
 * zone, not the viewer's and not UTC. Reading it with `new Date()` would silently
 * use whatever zone the merchant's laptop happens to be in.
 */
/**
 * Recombines a separate date field and time field into a `datetime-local` value.
 *
 * They are separate in the interface because Polaris has no datetime component —
 * `s-date-field` is date-only — and two Polaris fields beat one native input that would
 * style itself differently from everything around it. This is where that seam closes.
 *
 * A date with no time is not an error: the merchant said which day and left the hour to
 * us, so it takes the caller's default. A time with no date is nothing at all, because
 * an hour on no particular day cannot be scheduled.
 */
export function joinDateAndTime(
  date: string | null | undefined,
  time: string | null | undefined,
  fallbackTime: string,
): string {
  const day = String(date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return "";

  const at = String(time ?? "").trim();
  return `${day}T${/^\d{2}:\d{2}$/.test(at) ? at : fallbackTime}`;
}

export function localInputToUtc(value: string, timeZone: string): string | null {
  return resolveLocalInput(value, timeZone)?.utc ?? null;
}

/**
 * What a typed wall-clock time was, as the clocks in that zone saw it.
 *
 * - `exact`: it happens once.
 * - `skipped`: the clocks jumped past it (spring forward). It is moved forward by the
 *   jump, so 02:30 on a morning that goes from 02:00 to 03:00 becomes 03:30.
 * - `ambiguous`: it happens twice (fall back). The first occurrence is taken.
 *
 * Both rules are P3.9's.
 */
export type LocalTimeKind = "exact" | "skipped" | "ambiguous";

/**
 * Converts a datetime-local value in `timeZone` to a UTC instant, and says which case it was.
 *
 * The offset has to be the one in force *at the instant being computed*. The first
 * version looked it up at the typed wall-clock time read as if it were UTC -- up to the
 * zone's whole offset away from the real instant -- so every time within that distance of
 * a clock change was stored an hour off: a New York sale typed for 04:00 on 8 March ran at
 * 05:00, and in Auckland every sale from Saturday 14:00 to Sunday 02:00 ran an hour early
 * (#814, #703).
 *
 * So every offset in force near the time is tried, and an instant is kept only if it
 * reads back as exactly the typed time. One candidate is an ordinary time; two is a
 * repeated hour; none is a skipped one.
 */
export function resolveLocalInput(
  value: string,
  timeZone: string,
): { utc: string; kind: LocalTimeKind } | null {
  if (!value) return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;

  const [, y, mo, d, h, mi] = match.map(Number) as unknown as number[];
  const naive = Date.UTC(y, mo - 1, d, h, mi);

  // The offsets in force within a day either side: every zone's changes are further
  // apart than that, so this is every offset the typed time could be read under.
  const DAY = 24 * 60 * 60_000;
  const offsets = [
    ...new Set([naive - DAY, naive, naive + DAY].map((at) => zoneOffsetMs(new Date(at), timeZone))),
  ];
  const candidates = [...new Set(offsets.map((offset) => naive - offset))].sort((a, b) => a - b);
  const exact = candidates.filter((at) => at + zoneOffsetMs(new Date(at), timeZone) === naive);

  if (exact.length === 1) return { utc: new Date(exact[0]).toISOString(), kind: "exact" };
  if (exact.length > 1) return { utc: new Date(exact[0]).toISOString(), kind: "ambiguous" };

  // No instant reads back as the typed time: the clocks jumped over it. Reading it with
  // the offset from before the jump lands the same distance past the jump, which is
  // "moved forward by the gap".
  return { utc: new Date(candidates[candidates.length - 1]).toISOString(), kind: "skipped" };
}

/**
 * A sentence for the campaign page when a typed time was skipped or repeated, or null.
 *
 * Without it a merchant who typed 02:30 on a spring-forward morning sees 03:30 on the
 * campaign and has no way to tell whether that is a bug.
 */
export function clockNote(
  which: "starts" | "ends",
  typed: string,
  resolved: { utc: string; kind: LocalTimeKind },
  timeZone: string,
): string | null {
  if (resolved.kind === "exact") return null;
  const [day, time] = typed.split("T");
  const actual = utcToLocalInput(resolved.utc, timeZone).split("T")[1];

  return resolved.kind === "skipped"
    ? `The clocks go forward on ${day} in ${timeZone}, so ${time} does not happen that day. ` +
        `The campaign ${which} at ${actual} instead.`
    : `The clocks go back on ${day} in ${timeZone}, so ${time} happens twice that day. ` +
        `The campaign ${which} at the first ${time}, before the clocks change.`;
}

/** A zone's UTC offset in milliseconds at a given instant. */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);

  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );

  return asUtc - instant.getTime();
}

/** Formats a UTC instant back into a datetime-local value in the store's zone. */
export function utcToLocalInput(iso: string | undefined, timeZone: string): string {
  if (!iso) return "";

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(iso));

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  // en-CA gives ISO-ish parts; hour can come back as "24" at midnight.
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}`;
}

/**
 * Which occurrence a scheduled run is for.
 *
 * `campaign_runs` carries a unique index on (campaign, occurrence, kind), documented as
 * making recurring runs idempotent so a duplicate scheduler tick cannot double-apply.
 * That only works if the key identifies the *occurrence*. It used to be
 * `${kind}-${Date.now()}`, which identifies the instant a run happened to start — so two
 * ticks two milliseconds apart produced two different keys and two runs, and the index
 * fired only on an exact-millisecond collision, which is the one case where it was least
 * useful.
 *
 * A windowed campaign has a real answer: the window's own start or end. Two ticks that
 * both find the same window due now produce the same key, the second loses the insert,
 * and the loser stands down instead of applying a second time.
 *
 * Manual runs keep the instant, deliberately. Deduplicating those is not what the index
 * is for — a merchant clicking Apply is watching the screen, the button disables itself,
 * and collapsing two deliberate applies seconds apart would break the ordinary
 * apply/revert/apply-again rhythm for no safety gained.
 */
export function occurrenceKeyFor(
  schedule: Schedule,
  transition: Transition,
  now: Date = new Date(),
): string {
  const kind = transition === "apply" ? "APPLY" : "REVERT";

  if (schedule.kind !== "window") return `${kind}-${now.getTime()}`;

  // Normalised through Date, so "2026-08-26T10:00:00Z" and "2026-08-26T10:00:00.000Z"
  // are the same occurrence rather than two.
  const instant =
    transition === "apply"
      ? new Date(schedule.startAt).toISOString()
      : schedule.endAt
        ? new Date(schedule.endAt).toISOString()
        // A window with no end is reverted by hand, so the occurrence is the moment it
        // was asked for. There is no scheduled instant to name.
        : new Date(now).toISOString();

  return `${kind}@${instant}`;
}
