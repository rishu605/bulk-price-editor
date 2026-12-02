/**
 * A price the merchant changed in Shopify while no campaign had the variant becomes its
 * baseline (#874, D36).
 *
 * Drift is narrow on purpose: an edit under a running campaign is a question for the
 * merchant (`checkForDrift`). Outside one, the edit is the merchant running their store,
 * and the baseline used to keep the old price regardless. The next sale discounted from a
 * price the product no longer had, its strike-through showed a "was" price nobody had set,
 * and ending it wrote the old price back over the merchant's own. #745 made that visible
 * as "changed outside this app"; now the baseline follows the edit as it arrives, with an
 * entry in the activity log naming both prices, so a mistaken edit can be found and put
 * right with a recapture or a CSV import.
 */

import prisma from "../db.server";
import { auditMoney } from "../lib/audit/money";
import { SHOPIFY_ADMIN_ACTOR } from "../lib/audit/actor";
import { LANDED } from "../lib/execution/landed";
import { adoptBaselines } from "./baseline-adopt.server";
import { inheritorOf } from "./campaigns/handover.server";

/**
 * Campaigns that have a variant's price in hand: keeping it live, or still putting it there or
 * taking it back. An edit to one of their variants is not the merchant's new baseline.
 */
const HOLDING = ["APPLYING", "ACTIVE", "PARTIAL", "HELD", "REVERTING"] as const;

/** Runs not yet finished, whose ledger rows are prices still to be written or checked. */
const IN_FLIGHT = ["PLANNING", "QUEUED", "EXECUTING", "VERIFYING"] as const;

/** The fields of a webhook delivery that moved since the mirror last saw the variant. */
export interface MerchantEdit {
  /** The new price, when the price moved. */
  price?: bigint;
  /** The new compare-at, when the compare-at moved; null when the merchant cleared it. */
  compareAt?: bigint | null;
}

/**
 * Whether a campaign has this variant's price in hand (#874).
 *
 * Asked after `checkForDrift` found no campaign keeping the price live, which leaves the ones it
 * deliberately passes over: a campaign still applying (#878), one handing its variants back,
 * and one a revert handed the variant to while it is applying. A run in flight with a row for
 * the variant is one of these, whatever its campaign's status says. An edit to any of them is
 * left as it is today, for the run to settle and #745 to show.
 */
export async function inCampaignHands(shopId: string, variantGid: string): Promise<boolean> {
  const writing = await prisma.variantChange.findFirst({
    where: { shopId, variantGid, surfaceKind: "BASE", priceListGid: "", run: { status: { in: [...IN_FLIGHT] } } },
    select: { id: true },
  });
  if (writing) return true;

  const newest = await prisma.variantChange.findFirst({
    where: { shopId, variantGid, surfaceKind: "BASE", priceListGid: "", status: { in: [...LANDED] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { intendedPrice: true, run: { select: { kind: true, campaign: { select: { status: true } } } } },
  });
  if (!newest) return false;
  // A revert writes `resolve(without C)` (rule 6): the baseline, or another campaign's price.
  // Which campaign that was is the planner's answer, as drift asks it (#998).
  if (newest.run.kind === "REVERT") {
    const inheritor = newest.intendedPrice === null ? null : await inheritorOf(shopId, variantGid, newest.intendedPrice);
    return inheritor !== null && (HOLDING as readonly string[]).includes(inheritor.status);
  }
  return (HOLDING as readonly string[]).includes(newest.run.campaign.status);
}

/**
 * Makes the merchant's edit the variant's baseline, if it changes it and no campaign has the
 * variant. Returns whether it did.
 *
 * Only the fields the edit moved are taken: a compare-at the delivery merely repeats keeps
 * the baseline's own, because the storefront's may still be a finished sale's strike-through
 * that its revert could not clear, and adopting that is the compounding rule 1 forbids. A
 * variant with no baseline yet has nothing to follow; its first capture or enrolment reads
 * the price from the mirror.
 */
export async function followMerchantEdit(
  shopId: string,
  variantGid: string,
  currency: string,
  edit: MerchantEdit,
): Promise<boolean> {
  const current = await prisma.baseline.findFirst({
    where: { shopId, variantGid, surfaceKind: "BASE", priceListGid: "", supersededAt: null },
    select: { basePrice: true, baseCompareAt: true, currency: true },
  });
  // A store whose currency changed is the catalogue sync's to recapture, not one edit's.
  if (!current || current.currency !== currency) return false;

  const price = edit.price ?? current.basePrice;
  const compareAt = edit.compareAt !== undefined ? edit.compareAt : current.baseCompareAt;
  // Put back to what the baseline already says: nothing to follow.
  if (price === current.basePrice && compareAt === current.baseCompareAt) return false;
  if (await inCampaignHands(shopId, variantGid)) return false;

  const money = (minor: bigint | null) => auditMoney(minor, currency);
  await prisma.$transaction(async (tx) => {
    await adoptBaselines(
      tx,
      shopId,
      [{ variantGid, priceListGid: "", currency, observedPrice: price, observedCompareAt: compareAt }],
      SHOPIFY_ADMIN_ACTOR,
      new Date(),
      "MERCHANT_EDIT",
    );
    await tx.auditLogEntry.create({
      data: {
        shopId,
        actor: SHOPIFY_ADMIN_ACTOR,
        action: "baselines.merchant_edit",
        entity: "Variant",
        entityId: variantGid,
        before: { variantGid, price: money(current.basePrice), compareAt: money(current.baseCompareAt) } as never,
        after: { variantGid, price: money(price), compareAt: money(compareAt) } as never,
      },
    });
  });
  return true;
}
