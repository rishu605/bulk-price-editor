/**
 * Calling off or moving a scheduled campaign before it starts (#760).
 *
 * The state machine always allowed `SCHEDULED -> DRAFT | CANCELLED`, and nothing ever asked
 * for either. A merchant whose "Black Friday 2026" plans changed could let it go live and
 * revert it at once -- a real price change customers may see -- or leave it and hope. A
 * typo in the date had the same two options.
 *
 * None of this writes a price. Each change is conditional on the campaign still being
 * SCHEDULED when it lands, so it cannot overtake the scheduler claiming the campaign to
 * apply it: whichever reads SCHEDULED first wins, and the other is told plainly.
 *
 * And a window that has ended, taken away by the hand apply that its end would otherwise
 * revert a minute later (#1146): `clearEndedWindow`, which is Unschedule's write.
 */

import prisma from "../../db.server";
import { AppError } from "../../lib/errors/app-error";
import { ownRecordOf } from "../../lib/campaigns/own-record";
import { START_CONFIRMED_KEY, type StartConfirmation } from "../../lib/campaigns/start-confirmation";
import { describeState, type CampaignState } from "../../lib/lifecycle/transitions";
import type { AdminClient } from "../../lib/execution/sync-executor";
import { formatScheduleInstant, handApplyClearsWindow, parseSchedule, scheduleWarnings, type Schedule } from "../../lib/scheduling/window";
import { recurrenceFromFields } from "../../lib/scheduling/recurrence-input";
import type { Recurrence } from "../../lib/scheduling/recurrence-rule";
import { skipOccurrence } from "../recurrence.server";
import { leadFor, runTimeWarnings, scopeRows } from "../run-estimate.server";
import { windowInputProblem } from "../../lib/scheduling/window-input";
import { windowInStoreZone } from "../shop-timezone.server";
import { noteCampaign, transitionCampaign } from "./lifecycle.server";
import { confirmStart, saveStart } from "./start-confirmation.server";
import { keepShownTimes, keepTypedTimes } from "./zone-shift.server";

async function scheduled(shopId: string, campaignId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, shopId },
    // Its window, and nothing of what it prices: neither change below touches that (#1141).
    select: { id: true, name: true, status: true, schedule: true, startAt: true, endAt: true },
  });
  if (!campaign) {
    throw new AppError({ code: "NOT_FOUND", userMessage: "That campaign no longer exists. Reload the page." });
  }
  if (campaign.status !== "SCHEDULED") throw notScheduled(campaign.name, campaign.status as CampaignState);
  return campaign;
}

function notScheduled(name: string, status: CampaignState): AppError {
  return new AppError({
    code: "VALIDATION",
    userMessage:
      `"${name}" is ${describeState(status).label.toLowerCase()}, not scheduled, so there is no schedule to change. ` +
      "Nothing was changed. Reload the page to see where it is now.",
  });
}

/**
 * Called off for good. A cancelled campaign never runs; it can be duplicated into a new
 * draft, which is how "the same sale, another month" is meant to be made.
 */
export async function cancelScheduled(shopId: string, campaignId: string, actor: string): Promise<string> {
  const campaign = await scheduled(shopId, campaignId);

  const result = await transitionCampaign(shopId, campaignId, "CANCELLED", {
    reason: "cancelled before it started",
    actor,
  });
  if (!result.changed) throw notScheduled(campaign.name, result.from);

  return `"${campaign.name}" is cancelled. It will not start, and no price was changed.`;
}

/**
 * Back to a draft with no dates. Nothing runs until somebody schedules or applies it.
 *
 * The dates go with it: a draft that kept its window would revert on the old end date the
 * first time it was applied by hand, and so does everything about them -- a refused start
 * (#975), a missed or late end. What stays of the blob is the campaign's own record, by name
 * (`ownRecordOf`): a typed confirmation, since moving the dates changes nothing it writes
 * (#1009), and a refused run until a later one claims it (#1046). What it prices is in its own
 * columns (#884), which this does not write (#1141).
 */
export async function unschedule(
  shopId: string,
  campaignId: string,
  actor: string,
  reason = "unscheduled before it started",
): Promise<string> {
  const campaign = await scheduled(shopId, campaignId);

  const result = await transitionCampaign(shopId, campaignId, "DRAFT", { reason, actor });
  if (!result.changed) throw notScheduled(campaign.name, result.from);

  await withoutDates(shopId, campaignId, campaign, actor);
  return `"${campaign.name}" is a draft again, with no dates. Nothing will run until you schedule or apply it.`;
}

/** The history's entry when a hand apply takes away a window that had ended (#1146). */
export const ENDED_WINDOW_CLEARED = "its window had ended, so its old dates were cleared and it runs by hand, with no end";

/**
 * A hand apply of a campaign whose window has ended, made to run with no end (#1146): its
 * dates cleared as Unschedule clears them, just before the apply takes its claim, so no tick
 * ever finds it applying, or applied, past that end. See `handApplyClearsWindow`.
 *
 * A scheduled one is unscheduled outright, to a draft, so a claim the run gives back goes there
 * rather than to Scheduled with no dates. A completed one stays completed, and its history says
 * why its dates went. Returns the state the campaign is in now when it cleared a window, which a
 * claim given back returns to, or null when it left the campaign as it was.
 */
export async function clearEndedWindow(
  shopId: string,
  campaignId: string,
  actor: string,
  now: Date = new Date(),
): Promise<CampaignState | null> {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, shopId },
    // Its window, as `scheduled` reads it: what it prices is not touched here (#1141).
    select: { id: true, name: true, status: true, schedule: true, startAt: true, endAt: true },
  });
  if (!campaign || !handApplyClearsWindow(parseSchedule(campaign.schedule), campaign.status, now)) return null;

  if (campaign.status === "SCHEDULED") {
    await unschedule(shopId, campaignId, actor, ENDED_WINDOW_CLEARED);
    return "DRAFT";
  }
  await withoutDates(shopId, campaignId, campaign, actor);
  await noteCampaign(shopId, campaignId, ENDED_WINDOW_CLEARED, { actor });
  return campaign.status as CampaignState;
}

/** The dates gone, and what it prices kept: Unschedule's write, and its audit entry. */
async function withoutDates(
  shopId: string,
  campaignId: string,
  campaign: { schedule: unknown; startAt: Date | null; endAt: Date | null },
  actor: string,
): Promise<void> {
  await prisma.campaign.update({
    where: { id: campaignId },
    data: { schedule: { ...ownRecordOf(campaign.schedule), kind: "manual" } as never, startAt: null, endAt: null },
  });
  await prisma.auditLogEntry.create({
    data: {
      shopId,
      actor: actor ?? null,
      action: "campaign.unschedule",
      entity: "Campaign",
      entityId: campaignId,
      before: { startAt: campaign.startAt?.toISOString() ?? null, endAt: campaign.endAt?.toISOString() ?? null } as never,
    },
  });
}

/**
 * New dates for a campaign that has not started. The caller has already checked them
 * with `windowInputProblem`, future start included, and its start with `saveStart`:
 * `confirmation` is the typed confirmation that check asked for, when it asked (#1009).
 * One it did not ask for again stays, since moving the dates changes nothing it writes.
 * The new window replaces the old, and of the rest only the campaign's own record stays, as
 * `unschedule` keeps it. What it prices is in its columns, which this does not write (#1141).
 */
export async function reschedule(
  shopId: string,
  campaignId: string,
  window: { startUtc: string; endUtc: string | null; clockNotes: string[]; zone: string },
  actor: string,
  confirmation?: StartConfirmation,
  /** How the new dates repeat (#815): the new first sale's rule, or none. */
  recurrence?: Recurrence,
  /** Start early (#829): how far ahead, or true with no rate to measure yet; undefined is off. */
  early?: { applyLeadMinutes: number | null },
): Promise<string> {
  const campaign = await scheduled(shopId, campaignId);
  const previous = (campaign.schedule ?? {}) as Record<string, unknown>;

  const updated = await prisma.campaign.updateMany({
    // Conditional on SCHEDULED: a tick that claimed it a moment ago has started the sale,
    // and moving the dates under a running apply would describe a window it is not in.
    where: { id: campaignId, shopId, status: "SCHEDULED" },
    data: {
      schedule: {
        ...ownRecordOf(previous),
        kind: "window",
        startAt: window.startUtc,
        ...(window.endUtc ? { endAt: window.endUtc } : {}),
        ...(previous.revertBufferMinutes !== undefined ? { revertBufferMinutes: previous.revertBufferMinutes } : {}),
        ...(window.clockNotes.length > 0 ? { clockNotes: window.clockNotes } : {}),
        // The zone the new dates were typed in (#799).
        zone: window.zone,
        ...(confirmation ? { [START_CONFIRMED_KEY]: confirmation } : {}),
        ...(recurrence ? { recurrence } : {}),
        ...(early ? { startEarly: true, ...(early.applyLeadMinutes ? { applyLeadMinutes: early.applyLeadMinutes } : {}) } : {}),
      } as never,
      startAt: new Date(window.startUtc),
      endAt: window.endUtc ? new Date(window.endUtc) : null,
    },
  });
  if (updated.count === 0) {
    const now = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId }, select: { status: true } });
    throw notScheduled(campaign.name, now.status as CampaignState);
  }

  await prisma.auditLogEntry.create({
    data: {
      shopId,
      actor: actor ?? null,
      action: "campaign.reschedule",
      entity: "Campaign",
      entityId: campaignId,
      before: { startAt: campaign.startAt?.toISOString() ?? null, endAt: campaign.endAt?.toISOString() ?? null } as never,
      after: {
        startAt: window.startUtc,
        endAt: window.endUtc,
        ...(confirmation ? { startConfirmed: confirmation } : {}),
        ...(recurrence ? { repeats: recurrence.freq } : {}),
      } as never,
    },
  });

  return `"${campaign.name}" has new dates.`;
}

const SCHEDULE_INTENTS = new Set([
  "cancel-schedule",
  "unschedule",
  "reschedule",
  "keep-typed-time",
  "keep-shown-time",
  "skip-occurrence",
  "unskip-occurrence",
]);

/**
 * The campaign page's schedule intents, answered before any of the machinery that prices,
 * the way `housekeepingAction` answers its own. Null for any other intent. With them, the
 * confirmation that lets the scheduler and Flow start it (#1009), which writes no price either.
 *
 * A refusal -- the campaign started a moment ago, or the dates cannot run -- comes back as
 * a message on the page rather than an error screen: the merchant can act on it there.
 *
 * `client` is for the store's zone, asked of Shopify only by the intents that read a time
 * of day (#799): new dates are typed on the store's clock, and keeping the time a campaign
 * was set for means keeping it on the clock the store is on now.
 */
export async function scheduleAction(
  shopId: string,
  campaignId: string,
  intent: string,
  form: FormData,
  client: AdminClient,
  actor: string,
): Promise<{ ok: boolean; message: string } | null> {
  if (intent === "confirm-start") return confirmStart(shopId, campaignId, String(form.get("confirmation") ?? ""), actor);
  if (!SCHEDULE_INTENTS.has(intent)) return null;

  try {
    if (intent === "cancel-schedule") return { ok: true, message: await cancelScheduled(shopId, campaignId, actor) };
    if (intent === "unschedule") return { ok: true, message: await unschedule(shopId, campaignId, actor) };
    // After the store's zone changed under a campaign's times (#799).
    if (intent === "keep-typed-time") return await keepTypedTimes(shopId, campaignId, client, actor);
    if (intent === "keep-shown-time") return await keepShownTimes(shopId, campaignId, String(form.get("zone") ?? ""), actor);
    // One occurrence of a repeating campaign (#815): writes no price.
    if (intent === "skip-occurrence" || intent === "unskip-occurrence") {
      return await skipOccurrence(shopId, campaignId, String(form.get("occurrence") ?? ""), intent === "skip-occurrence", actor);
    }

    const field = (name: string) => String(form.get(name) ?? "");
    const typedIn = await windowInStoreZone(
      shopId,
      client,
      actor,
      { startDate: field("startDate"), startTime: field("startTime"), endDate: field("endDate"), endTime: field("endTime") },
      "The dates were not changed.",
    );
    if (!typedIn.ok) return { ok: false, message: typedIn.message };
    const { zone, ...window } = typedIn;
    if (!window.startUtc || !zone) {
      return {
        ok: false,
        message: "Start: a scheduled campaign needs a start date. To take its dates away, use Unschedule instead. The dates were not changed.",
      };
    }
    const problem = windowInputProblem({
      ...window,
      now: new Date(),
      futureStart: true,
      describe: (iso) => `${formatScheduleInstant(iso, zone)} (${zone})`,
    });
    if (problem) return { ok: false, message: `${problem} The dates were not changed.` };

    // How the new dates repeat (#815): the dialog's Repeats fields, or, from a form without them,
    // the rule it had, read against the new first sale.
    const previous = parseSchedule((await prisma.campaign.findFirst({ where: { id: campaignId, shopId }, select: { schedule: true } }))?.schedule);
    const rule = previous.kind === "window" ? previous.recurrence : undefined;
    const repeating = recurrenceFromFields(
      form.has("repeat")
        ? { repeat: field("repeat"), days: form.getAll("repeatDay").map(String), every: field("repeatEvery"), until: field("repeatUntil") }
        : {
            repeat: rule ? rule.freq.toLowerCase() : "",
            days: rule?.byDay ?? [],
            every: rule?.intervalDays ? String(rule.intervalDays) : "",
            until: rule?.until ?? "",
          },
      { startUtc: window.startUtc, endUtc: window.endUtc, zone },
    );
    if (repeating.problem) return { ok: false, message: `${repeating.problem} The dates were not changed.` };

    // New dates are a save of its start, which the scheduler makes with nobody there to type
    // the word (#1009): asked here when the start would be refused without it.
    const stored = await prisma.campaign.findFirst({ where: { id: campaignId, shopId } });
    const start = stored ? await saveStart(shopId, stored, field("confirmation"), actor) : { ok: true as const };
    if (!start.ok) {
      return { ok: false, message: `${start.unconfirmed} Type “apply” in the box to confirm it as it is now. The dates were not changed.` };
    }

    // Start early (#829): the dialog's checkbox, or from a form without it, what it had. Its
    // lead is worked out again, from the scope and the store's run rate as they are now.
    const early = form.has("startEarly") ? field("startEarly") === "on" : previous.kind === "window" && previous.startEarly === true;
    const lead = early && stored ? await leadFor(shopId, await scopeRows(shopId, stored)) : null;
    const message = await reschedule(
      shopId,
      campaignId,
      { ...window, startUtc: window.startUtc, zone },
      actor,
      start.confirmation,
      repeating.recurrence,
      early ? { applyLeadMinutes: lead } : undefined,
    );
    return { ok: true, message: [message, ...window.clockNotes].join(" ") };
  } catch (error) {
    if (error instanceof AppError && error.code === "VALIDATION") return { ok: false, message: error.userMessage };
    throw error;
  }
}

/**
 * What the campaign page warns about its schedule: the window's own shape, and, before it
 * starts, a window shorter than this store's runs are likely to take (#829).
 */
export async function pageScheduleWarnings(shopId: string, schedule: Schedule, state: CampaignState, rows: number): Promise<string[]> {
  return [...scheduleWarnings(schedule), ...(state === "SCHEDULED" ? await runTimeWarnings(shopId, schedule, rows) : [])];
}
