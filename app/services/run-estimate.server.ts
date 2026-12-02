/**
 * The store's run rate and a campaign's size, for Start early and the short-window warning
 * (#829). See `run-estimate.ts`.
 */

import type { Campaign } from "@prisma/client";

import prisma from "../db.server";
import { applyLeadMinutes, shortWindowWarning, storeRate } from "../lib/scheduling/run-estimate";
import type { Schedule } from "../lib/scheduling/window";
import { scopeOf } from "./campaigns/model.server";
import { astToWhere } from "./segments.server";

/** How many recent runs the rate is read from. */
const RECENT_RUNS = 10;

/** Prices a minute this store's recent finished whole-campaign runs wrote, or null. */
export async function storeRunRate(shopId: string): Promise<number | null> {
  const runs = await prisma.campaignRun.findMany({
    where: {
      shopId,
      kind: { in: ["APPLY", "REVERT"] },
      status: "COMPLETED",
      startedAt: { not: null },
      finishedAt: { not: null },
      verifiedRows: { gte: 50 },
      // One variant's revert is no measure of a whole run.
      NOT: { occurrenceKey: { startsWith: "VARIANT-" } },
    },
    orderBy: { finishedAt: "desc" },
    take: RECENT_RUNS,
    select: { verifiedRows: true, startedAt: true, finishedAt: true },
  });
  return storeRate(runs.map((run) => ({ rows: run.verifiedRows, startedAt: run.startedAt!, finishedAt: run.finishedAt! })));
}

/** The variants a campaign's scope covers now, less the ones it lets go. */
export async function scopeRows(shopId: string, campaign: Parameters<typeof scopeOf>[1] & Pick<Campaign, "excludedVariantGids">): Promise<number> {
  const where = astToWhere(shopId, await scopeOf(shopId, campaign));
  return prisma.variantIndex.count({
    where: { shopId, deletedAt: null, AND: [where], NOT: { variantGid: { in: campaign.excludedVariantGids } } },
  });
}

/** How early a campaign of this size should start on this store, or null with no rate yet. */
export async function leadFor(shopId: string, rows: number): Promise<number | null> {
  return applyLeadMinutes(rows, await storeRunRate(shopId));
}

/** The warnings a window owes from how long its runs will take, for the campaign page. */
export async function runTimeWarnings(shopId: string, schedule: Schedule, rows: number): Promise<string[]> {
  if (schedule.kind !== "window" || !schedule.endAt || rows === 0) return [];
  const minutes = Math.round((Date.parse(schedule.endAt) - Date.parse(schedule.startAt)) / 60_000);
  const warning = shortWindowWarning(minutes, rows, await storeRunRate(shopId));
  return warning ? [warning] : [];
}
