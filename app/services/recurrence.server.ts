/**
 * Moving each recurring campaign on to its next occurrence (#815, D38).
 *
 * A recurring campaign's window is the occurrence it is armed for, so the scheduler starts and
 * ends it like any window. This is the step after: once that occurrence is over, the window is
 * moved to the next one and the campaign is Scheduled again -- the COMPLETED → SCHEDULED move
 * the lifecycle has always kept for recurrence. Over means one of two things:
 *
 * - **Completed.** Its revert finished, on schedule or pressed by hand. A run left Partial is
 *   not moved on: its prices need a person first, as for any campaign.
 * - **Missed.** Still Scheduled after its window closed -- the scheduler was down for the whole
 *   of it. A finished occurrence is never started late; the next one is armed, and the campaign
 *   says which it missed.
 *
 * Each move is a schedule write and a transition, with its reason in the campaign's history.
 * The series ends after its last day: the campaign stays Completed.
 */

import { Prisma } from "@prisma/client";

import prisma from "../db.server";
import { SCHEDULER_ACTOR } from "../lib/audit/actor";
import { logger } from "../lib/logging/logger";
import { isRecurring, rearmed, withSkip } from "../lib/scheduling/recurrence";
import { formatScheduleInstant, parseSchedule, revertMoment } from "../lib/scheduling/window";
import { noteCampaign, transitionCampaign } from "./campaigns/lifecycle.server";

/** Campaigns with a repeat rule, read from the schedule's own JSON. */
export const IS_RECURRING = {
  schedule: { path: ["recurrence", "freq"], not: Prisma.AnyNull },
} satisfies Prisma.CampaignWhereInput;

/** Re-arms every recurring campaign whose occurrence is over. Returns how many moved on. */
export async function rearmRecurring(now: Date): Promise<number> {
  const campaigns = await prisma.campaign.findMany({
    where: { status: { in: ["COMPLETED", "SCHEDULED"] }, practice: false, shop: { uninstalledAt: null }, ...IS_RECURRING },
    select: { id: true, name: true, shopId: true, status: true, schedule: true, shop: { select: { timezone: true } } },
  });

  let moved = 0;
  for (const campaign of campaigns) {
    try {
      const schedule = parseSchedule(campaign.schedule);
      if (!isRecurring(schedule)) continue;
      const revertAt = revertMoment(schedule);
      const missed = campaign.status === "SCHEDULED" && revertAt !== null && now.getTime() >= revertAt;
      if (campaign.status === "SCHEDULED" && !missed) continue;

      const next = rearmed(schedule, campaign.shop.timezone, now);
      if (!next) continue; // The series is over.

      const zone = schedule.zone ?? campaign.shop.timezone;
      const when = `${formatScheduleInstant(next.startAt, zone)} (${zone})`;
      const updated = await prisma.campaign.updateMany({
        // Conditional on what was read: a merchant who pressed Apply or changed the dates in
        // the meantime decided something this must not overwrite.
        where: { id: campaign.id, status: campaign.status, schedule: { equals: campaign.schedule as Prisma.InputJsonValue } },
        data: {
          schedule: { ...(campaign.schedule as Record<string, unknown>), startAt: next.startAt, endAt: next.endAt, clockNotes: undefined } as never,
          startAt: new Date(next.startAt),
          endAt: new Date(next.endAt),
        },
      });
      if (updated.count === 0) continue;

      if (missed) {
        await noteCampaign(
          campaign.shopId,
          campaign.id,
          `Missed the occurrence from ${formatScheduleInstant(schedule.startAt, zone)}: Anchor wasn't running for the whole of ` +
            `its window, and a finished sale is never started late. The next one starts ${when}.`,
        );
      } else {
        await transitionCampaign(campaign.shopId, campaign.id, "SCHEDULED", {
          actor: SCHEDULER_ACTOR,
          reason: `repeats: next occurrence ${when}`,
        });
      }
      moved++;
    } catch (error) {
      // One campaign's rule must not stop the others, or the tick.
      logger.warn("could not move a recurring campaign on", {
        shopId: campaign.shopId,
        campaignId: campaign.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return moved;
}

/**
 * Skips one occurrence of a recurring campaign, or undoes the skip, from its page (#815,
 * "skip-next"). Returns the sentence the page shows.
 *
 * Skipping the one it is armed for moves the window to the next, and is refused while that
 * one is running: ending it is Revert's, which writes prices. Any other is only remembered.
 */
export async function skipOccurrence(
  shopId: string,
  campaignId: string,
  startAt: string,
  skip: boolean,
  actor: string,
  now: Date = new Date(),
): Promise<{ ok: boolean; message: string }> {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, shopId },
    select: { status: true, schedule: true, shop: { select: { timezone: true } } },
  });
  const schedule = campaign ? parseSchedule(campaign.schedule) : null;
  if (!campaign || !schedule || !isRecurring(schedule) || Number.isNaN(Date.parse(startAt))) {
    return { ok: false, message: "This campaign doesn't repeat, so there is nothing to skip. Reload the page." };
  }
  const zone = schedule.zone ?? campaign.shop.timezone;
  const when = `${formatScheduleInstant(startAt, zone)} (${zone})`;
  const armed = Date.parse(schedule.startAt) === Date.parse(startAt);
  if (skip && armed && campaign.status !== "SCHEDULED") {
    return { ok: false, message: `The sale from ${when} is ${campaign.status === "APPLYING" ? "starting" : "running"}. To end it, revert it; the next one is scheduled after.` };
  }
  if (Date.parse(startAt) <= now.getTime() && !armed) {
    return { ok: false, message: `The sale from ${when} has already started or passed. Nothing was changed.` };
  }

  const updated = withSkip(schedule, campaign.shop.timezone, startAt, skip, now);
  if (!updated) {
    return { ok: false, message: `Skipping the sale from ${when} would leave none after it, so nothing was changed. To stop it repeating, unschedule it.` };
  }
  const written = await prisma.campaign.updateMany({
    where: { id: campaignId, shopId, status: campaign.status, schedule: { equals: campaign.schedule as Prisma.InputJsonValue } },
    data: {
      schedule: { ...(campaign.schedule as Record<string, unknown>), startAt: updated.startAt, endAt: updated.endAt, recurrence: updated.recurrence } as never,
      startAt: new Date(updated.startAt),
      endAt: new Date(updated.endAt),
    },
  });
  if (written.count === 0) return { ok: false, message: "The campaign changed a moment ago. Reload the page and try again." };

  await prisma.auditLogEntry.create({
    data: {
      shopId,
      actor,
      action: skip ? "campaign.occurrence_skipped" : "campaign.occurrence_unskipped",
      entity: "Campaign",
      entityId: campaignId,
      after: { occurrence: startAt, next: updated.startAt } as never,
    },
  });
  const next = `${formatScheduleInstant(updated.startAt, zone)} (${zone})`;
  return {
    ok: true,
    message: skip
      ? `The sale from ${when} will be skipped. The next one starts ${next}.`
      : `The sale from ${when} will run after all.${armed ? "" : ` The next one starts ${next}.`}`,
  };
}
