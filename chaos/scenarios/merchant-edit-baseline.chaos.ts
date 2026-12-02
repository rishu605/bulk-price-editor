/**
 * A price the merchant changes while no campaign has the variant becomes its baseline
 * (#874, D36).
 *
 * Before this, nothing updated a baseline outside a campaign. The next sale discounted
 * from a price the product no longer had, and ending it wrote the old price back over the
 * merchant's own. Edits under a running campaign are still drift, and an edit to a variant a
 * run is still writing is left for the run to settle.
 *
 * Every edit arrives through the products webhook, as `inherited-handover.chaos.ts` drives
 * it; runs are the harness's real ones.
 */

import { describe, expect, it, vi } from "vitest";

import prisma from "../../app/db.server";
import { SHOPIFY_ADMIN_ACTOR } from "../../app/lib/audit/actor";
import { withChaos, type ChaosContext } from "../harness/scenario";

let pending: { shop: string; topic: string; payload: unknown; admin?: unknown } = { shop: "", topic: "", payload: {} };

vi.mock("../../app/shopify.server", () => ({
  authenticate: { webhook: async () => pending },
}));

// Handled in the request, as `inherited-handover.chaos.ts` explains: the same
// `processProductsWebhook` the worker drains with.
vi.mock("../../app/worker/web-queue.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/worker/web-queue.server")>()),
  webQueue: () => null,
}));

const webhookAdmin = {
  async graphql(_query: string, options?: { variables?: Record<string, unknown> }) {
    return { json: async () => ({ data: { product: { id: options?.variables?.id, isGiftCard: false } } }) };
  },
};

let clock = 60_000;

/** The products webhook for an edit in the Shopify admin: the store changes first. */
async function inShopify(chaos: ChaosContext, variantGid: string, change: { price?: string; compareAt?: string | null }) {
  const variant = chaos.fake.variants.get(variantGid)!;
  if (change.price !== undefined) variant.price = change.price;
  if (change.compareAt !== undefined) variant.compareAtPrice = change.compareAt;
  clock += 60_000;
  pending = {
    shop: chaos.fixture.domain,
    topic: "PRODUCTS_UPDATE",
    admin: webhookAdmin,
    payload: {
      admin_graphql_api_id: chaos.fixture.productOf.get(variantGid)!,
      title: "Edited product",
      status: "active",
      tags: "chaos",
      updated_at: new Date(Date.now() + clock).toISOString(),
      variants: [{ admin_graphql_api_id: variantGid, title: "V", price: variant.price, compare_at_price: variant.compareAtPrice }],
      variant_gids: [{ admin_graphql_api_id: variantGid }],
    },
  };
  const { action } = await import("../../app/routes/webhooks.products");
  await action({ request: new Request("https://example.invalid/webhooks/products", { method: "POST" }) } as never);
}

const baselinesOf = (shopId: string, variantGid: string) =>
  prisma.baseline.findMany({
    where: { shopId, variantGid, surfaceKind: "BASE", priceListGid: "" },
    orderBy: { capturedAt: "asc" },
    select: { basePrice: true, baseCompareAt: true, source: true, capturedBy: true, supersededAt: true },
  });

const currentBaseline = async (shopId: string, variantGid: string) =>
  (await baselinesOf(shopId, variantGid)).find((row) => row.supersededAt === null)!;

describe("chaos: a price the merchant changes outside any campaign (#874)", () => {
  it("becomes the baseline, logged, and the next sale discounts from it and ends on it", async () => {
    await withChaos("merchant-edit-baseline", { catalog: { products: 3, variantsPerProduct: 1 }, percent: -10 }, async (chaos) => {
      const { shopId, campaignId, variantGids, baseline } = chaos.fixture;
      const [onSale, edited] = variantGids;

      // A sale over the first variant only; the second has no campaign.
      await prisma.campaign.update({ where: { id: campaignId }, data: { excludedVariantGids: variantGids.slice(1) } });
      expect((await chaos.apply()).verified).toBe(1);

      await inShopify(chaos, edited, { price: "12.34" });

      const followed = await currentBaseline(shopId, edited);
      expect(Number(followed.basePrice), "the baseline kept the old price").toBe(1234);
      expect(followed.source).toBe("MERCHANT_EDIT");
      expect(followed.capturedBy).toBe(SHOPIFY_ADMIN_ACTOR);
      expect(followed.baseCompareAt).toBeNull();
      const history = await baselinesOf(shopId, edited);
      expect(history.map((row) => [Number(row.basePrice), row.supersededAt === null])).toEqual([
        [baseline.get(edited)!, false],
        [1234, true],
      ]);

      // In the activity log with both prices, and nothing for the drift queue.
      const logged = await prisma.auditLogEntry.findFirstOrThrow({ where: { shopId, action: "baselines.merchant_edit" } });
      expect(logged.actor).toBe(SHOPIFY_ADMIN_ACTOR);
      expect(logged.before).toMatchObject({ variantGid: edited, price: { minor: String(baseline.get(edited)!), currency: "USD" } });
      expect(logged.after).toMatchObject({ variantGid: edited, price: { minor: "1234", currency: "USD" }, compareAt: null });
      expect(await prisma.driftEvent.count({ where: { shopId } })).toBe(0);
      expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe("ACTIVE");

      // A compare-at edit alone is followed too, and keeps the price.
      await inShopify(chaos, edited, { compareAt: "20.00" });
      const withCompareAt = await currentBaseline(shopId, edited);
      expect([Number(withCompareAt.basePrice), Number(withCompareAt.baseCompareAt)]).toEqual([1234, 2000]);

      // A delivery repeating what the baseline already says adds nothing.
      const rows = (await baselinesOf(shopId, edited)).length;
      await inShopify(chaos, edited, {});
      expect((await baselinesOf(shopId, edited)).length).toBe(rows);

      // The variant joins the sale: 10% off the merchant's price, and back to it at the end.
      await prisma.campaign.update({ where: { id: campaignId }, data: { excludedVariantGids: variantGids.slice(2) } });
      await chaos.apply();
      expect(chaos.fake.priceOf(edited), "the sale discounted from the old baseline").toBe("11.11");
      await chaos.revert();
      expect(chaos.fake.priceOf(edited), "ending the sale put the old price back").toBe("12.34");
      expect(chaos.fake.priceOf(onSale)).toBe((baseline.get(onSale)! / 100).toFixed(2));
    });
  });

  it("is still drift under a running campaign: the campaign held, the baseline kept", async () => {
    await withChaos("merchant-edit-drift", { catalog: { products: 2, variantsPerProduct: 1 }, percent: -10 }, async (chaos) => {
      const { shopId, campaignId, variantGids, baseline } = chaos.fixture;
      const [onSale] = variantGids;
      await chaos.apply();

      await inShopify(chaos, onSale, { price: "1.23" });

      const event = await prisma.driftEvent.findFirst({ where: { shopId, variantGid: onSale, resolution: "PENDING" } });
      expect(event?.campaignId, "a hand edit under the sale raised no drift").toBe(campaignId);
      expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe("HELD");
      const kept = await currentBaseline(shopId, onSale);
      expect([Number(kept.basePrice), kept.source], "drift was taken as the new baseline").toEqual([baseline.get(onSale)!, "INSTALL_CAPTURE"]);
      expect(await prisma.auditLogEntry.count({ where: { shopId, action: "baselines.merchant_edit" } })).toBe(0);
    });
  });

  it("is left alone while a run is still writing the variant", async () => {
    await withChaos("merchant-edit-in-flight", { catalog: { products: 2, variantsPerProduct: 1 }, percent: -10 }, async (chaos) => {
      const { shopId, campaignId, variantGids, baseline } = chaos.fixture;
      const [writing] = variantGids;

      // Planned and ledgered, not yet written: the plan was computed from this baseline.
      const run = await prisma.campaignRun.create({
        data: { shopId, campaignId, kind: "APPLY", status: "EXECUTING", occurrenceKey: "merchant-edit-in-flight" },
      });
      await prisma.variantChange.create({
        data: {
          runId: run.id,
          shopId,
          variantGid: writing,
          surfaceKind: "BASE",
          priceListGid: "",
          currency: "USD",
          beforePrice: BigInt(baseline.get(writing)!),
          intendedPrice: BigInt(Math.round(baseline.get(writing)! * 0.9)),
          status: "PENDING",
        },
      });

      await inShopify(chaos, writing, { price: "4.56" });

      const kept = await currentBaseline(shopId, writing);
      expect([Number(kept.basePrice), kept.source], "an edit mid-run became the baseline").toEqual([baseline.get(writing)!, "INSTALL_CAPTURE"]);

      // Once the run is over, the next edit is the merchant's again.
      await prisma.campaignRun.update({ where: { id: run.id }, data: { status: "CANCELLED" } });
      await prisma.variantChange.updateMany({ where: { runId: run.id }, data: { status: "SKIPPED" } });
      await inShopify(chaos, writing, { price: "4.78" });
      expect(Number((await currentBaseline(shopId, writing)).basePrice)).toBe(478);
    });
  });
});
