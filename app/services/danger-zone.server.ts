/**
 * Settings → Your data → Danger zone (#820, PRD A-5.5 "danger zone").
 *
 * Two things a merchant may need to do to the whole store at once, each confirmed by typing:
 *
 * - **End every running campaign.** Each live campaign's revert, as Flow's "End campaign"
 *   asks for it: handed to the worker, keeping every price somebody edited by hand (#794).
 * - **Delete Anchor's data.** Campaigns, runs and their ledgers, baselines, segments, drift,
 *   imports, the activity log and the settings, gone; the install, the plan and its billing
 *   kept, and a fresh catalogue sync started to capture new baselines. Refused while any
 *   campaign keeps prices live or any run is writing: their sale prices would be left with
 *   no baseline to revert to.
 *
 * Recapturing every baseline is the third, and is the recapture page's own flow.
 */

import type { CampaignStatus } from "@prisma/client";

import prisma from "../db.server";
import type { AdminClient } from "../lib/execution/sync-executor";
import { KEPT_EDIT_REASON } from "../lib/campaigns/kept-edits";
import { startRun } from "./campaigns/start-run.server";
import { forgetShopErrors } from "./error-report.server";
import { startSync } from "./sync-job.server";

/** Campaigns keeping their prices on the storefront, which ending everything reverts. */
export const LIVE: readonly CampaignStatus[] = ["ACTIVE", "PARTIAL", "HELD"];

/** Campaigns a run is applying or ending right now. */
const WRITING: readonly CampaignStatus[] = ["APPLYING", "REVERTING"];

/** Runs not yet finished. */
const IN_FLIGHT = ["PLANNING", "QUEUED", "EXECUTING", "VERIFYING"] as const;

/** What the danger zone shows before anything is pressed. */
export interface DangerState {
  live: { id: string; name: string }[];
  /** Campaigns being applied or ended now: not ended by the button, and blocking a delete. */
  writing: number;
  /** What a delete removes. */
  counts: { campaigns: number; baselines: number; runs: number; segments: number; entries: number };
}

export async function dangerState(shopId: string): Promise<DangerState> {
  const [live, writing, campaigns, baselines, runs, segments, entries] = await Promise.all([
    prisma.campaign.findMany({ where: { shopId, status: { in: [...LIVE] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.campaign.count({ where: { shopId, status: { in: [...WRITING] } } }),
    prisma.campaign.count({ where: { shopId } }),
    prisma.baseline.count({ where: { shopId, supersededAt: null } }),
    prisma.campaignRun.count({ where: { shopId } }),
    prisma.segment.count({ where: { shopId } }),
    prisma.auditLogEntry.count({ where: { shopId } }),
  ]);
  return { live, writing, counts: { campaigns, baselines, runs, segments, entries } };
}

/**
 * Starts every live campaign's revert, and says how many were started and which were not.
 *
 * Each through `startRun` as Flow's end does: queued for the worker, one shop's runs one
 * at a time (D33), keeping hand-edited prices rather than writing over them unasked.
 */
export async function endEveryCampaign(
  shopId: string,
  client: AdminClient,
  actor: string,
): Promise<{ ended: string[]; refused: { name: string; reason: string }[] }> {
  const live = await prisma.campaign.findMany({
    where: { shopId, status: { in: [...LIVE] } },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });

  const ended: string[] = [];
  const refused: { name: string; reason: string }[] = [];
  for (const campaign of live) {
    try {
      await startRun(shopId, campaign.id, client, "settings", { actor, revert: true, keepEdited: true, skipReason: KEPT_EDIT_REASON });
      ended.push(campaign.name);
    } catch (error) {
      refused.push({ name: campaign.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  await prisma.auditLogEntry.create({
    data: { shopId, actor, action: "data.ended_every_campaign", entity: "Shop", entityId: shopId, after: { ended, refused } as never },
  });
  return { ended, refused };
}

/** Why a delete cannot go ahead now, or null when it can. */
export async function deleteRefusal(shopId: string): Promise<string | null> {
  const [live, writing, shop] = await Promise.all([
    prisma.campaign.findMany({ where: { shopId, status: { in: [...LIVE, ...WRITING] } }, select: { name: true } }),
    prisma.campaignRun.count({ where: { shopId, status: { in: [...IN_FLIGHT] } } }),
    prisma.shop.findUniqueOrThrow({ where: { id: shopId }, select: { syncStartedAt: true } }),
  ]);
  if (live.length > 0) {
    const names = live.slice(0, 3).map((campaign) => `“${campaign.name}”`).join(", ");
    return (
      `${live.length === 1 ? "A campaign is" : `${live.length} campaigns are`} still pricing the store (${names}${live.length > 3 ? ", …" : ""}). ` +
      "End every running campaign first: deleting their baselines would leave their sale prices with nothing to revert to."
    );
  }
  if (writing > 0) return "A run is still writing prices. Wait for it to finish, then delete.";
  if (shop.syncStartedAt) return "A catalogue sync is running. Wait for it to finish, then delete.";
  return null;
}

/**
 * Deletes everything Anchor keeps about the store but the install itself, then starts the
 * catalogue sync that captures fresh baselines.
 *
 * The shop row is deleted and made again in one transaction, with the same id and the fields
 * that are the install rather than its data: domain, token and scopes, plan and billing,
 * trial, development-store flag, timezone and install date. Deleting the row is what
 * `shop/redact` does, so every table keyed to the shop goes with it by the same cascades,
 * including any added later, without a list here to fall behind. The deletion's own entry
 * is the first in the new activity log, with what it removed.
 */
export async function deleteStoreData(
  shopId: string,
  client: AdminClient,
  actor: string,
): Promise<{ ok: true; removed: DangerState["counts"] } | { ok: false; message: string }> {
  const refusal = await deleteRefusal(shopId);
  if (refusal) return { ok: false, message: refusal };

  const { counts } = await dangerState(shopId);
  const kept = await prisma.shop.findUniqueOrThrow({
    where: { id: shopId },
    select: {
      domain: true,
      accessTokenEnc: true,
      scopes: true,
      planTier: true,
      variantCap: true,
      subscriptionGid: true,
      subscriptionStatus: true,
      trialEndsAt: true,
      planChangedAt: true,
      developerStore: true,
      timezone: true,
      installedAt: true,
      uninstalledAt: true,
    },
  });

  // Not reached by the cascade: its relation to the shop sets null (#785).
  await forgetShopErrors(kept.domain, shopId);
  await prisma.$transaction(
    async (tx) => {
      await tx.shop.delete({ where: { id: shopId } });
      await tx.shop.create({ data: { id: shopId, ...kept } });
      await tx.auditLogEntry.create({
        data: { shopId, actor, action: "data.deleted", entity: "Shop", entityId: shopId, before: counts },
      });
    },
    // A store with a long history cascades through millions of ledger rows.
    { timeout: 5 * 60_000, maxWait: 30_000 },
  );

  await startSync(shopId, client, actor);
  return { ok: true, removed: counts };
}
