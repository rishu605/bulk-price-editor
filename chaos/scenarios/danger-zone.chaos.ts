/**
 * Settings → Your data → Danger zone (#820, PRD A-5.5).
 *
 * Ending every running campaign queues each one's revert for the worker, which puts the
 * store's prices back. Deleting Anchor's data is refused while anything still prices the
 * store, and afterwards leaves the install -- same shop id, token, plan, timezone -- with
 * nothing else, a single activity entry saying what went, and a catalogue sync started.
 * Through the real services, the worker's real handler and the fake Shopify.
 */

import { describe, expect, it, vi } from "vitest";

import prisma from "../../app/db.server";
import { deleteRefusal, deleteStoreData, endEveryCampaign } from "../../app/services/danger-zone.server";
import { ringQueuedRuns, STRANDED_RUN_AFTER_MS } from "../../app/services/campaigns/queued-run.server";
import { inlineRuntime } from "../../app/worker/queue-runtime.server";
import type { JobRef, QueueName } from "../../app/worker/queues";
import { chaosAdminClient } from "../harness/http-client";
import { fixtureAdminClient, withChaos } from "../harness/scenario";

let endpoint = "";
vi.mock("../../app/services/admin-client.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/services/admin-client.server")>();
  return { ...actual, adminClientForShop: async (domain: string) => fixtureAdminClient(domain, endpoint) };
});

// No Redis: what the danger zone queues is run by the worker's tick below.
vi.mock("../../app/worker/web-queue.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/worker/web-queue.server")>()),
  webQueue: () => null,
}));

const ACTOR = "staff:gid://shopify/StaffMember/7";

describe("chaos: the danger zone (#820)", () => {
  it("ends every running campaign, then deletes everything but the install", async () => {
    await withChaos("danger-zone", { catalog: { products: 3, variantsPerProduct: 1 }, percent: -20 }, async (chaos) => {
      const { shopId, domain, campaignId, variantGids, baseline } = chaos.fixture;
      endpoint = chaos.server.endpoint();
      const client = chaosAdminClient(endpoint);
      await prisma.shop.update({ where: { id: shopId }, data: { planTier: "GROWTH", timezone: "Europe/Paris", settings: { minPrice: 5 } } });
      await prisma.segment.create({ data: { shopId, name: "Winter", filterAst: { groups: [] } } });
      await chaos.apply();
      const onSale = variantGids[0]!;
      expect(chaos.fake.priceOf(onSale)).toBe(((baseline.get(onSale)! * 0.8) / 100).toFixed(2));

      // Refused while the sale prices the store, naming it.
      expect(await deleteRefusal(shopId)).toContain("chaos/danger-zone");
      expect(await deleteStoreData(shopId, client, ACTOR)).toMatchObject({ ok: false });
      expect(await prisma.campaign.count({ where: { shopId } })).toBe(1);

      // Ending everything is a queued revert, run by the worker, that puts every price back.
      const ending = await endEveryCampaign(shopId, client, ACTOR);
      expect(ending).toEqual({ ended: ["chaos/danger-zone"], refused: [] });
      const handle = async (name: QueueName, ref: JobRef) => (await import("../../app/worker/handlers.server")).handleJob(name, ref);
      await ringQueuedRuns(inlineRuntime(handle), handle, { now: new Date(Date.now() + STRANDED_RUN_AFTER_MS + 1_000), shopId });
      expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status).toBe("COMPLETED");
      for (const gid of variantGids) expect(chaos.fake.priceOf(gid)).toBe((baseline.get(gid)! / 100).toFixed(2));
      expect(await deleteRefusal(shopId)).toBeNull();

      const kept = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } });
      const result = await deleteStoreData(shopId, client, ACTOR);
      expect(result).toMatchObject({ ok: true, removed: { campaigns: 1, baselines: variantGids.length, segments: 1 } });

      // The install survives, as it was.
      const after = await prisma.shop.findUniqueOrThrow({ where: { id: shopId } });
      expect(after).toMatchObject({
        domain,
        accessTokenEnc: kept.accessTokenEnc,
        planTier: "GROWTH",
        timezone: "Europe/Paris",
        installedAt: kept.installedAt,
        settings: {},
        initialSyncCompletedAt: null,
      });
      // And nothing else: the data, then the activity log down to the deletion's own entry.
      for (const [table, count] of Object.entries({
        campaigns: await prisma.campaign.count({ where: { shopId } }),
        runs: await prisma.campaignRun.count({ where: { shopId } }),
        ledger: await prisma.variantChange.count({ where: { shopId } }),
        baselines: await prisma.baseline.count({ where: { shopId } }),
        segments: await prisma.segment.count({ where: { shopId } }),
        mirror: await prisma.variantIndex.count({ where: { shopId } }),
      })) {
        expect(count, `${table} survived the delete`).toBe(0);
      }
      const log = await prisma.auditLogEntry.findMany({ where: { shopId }, select: { action: true, actor: true } });
      expect(log).toEqual([{ action: "data.deleted", actor: ACTOR }]);

      // A fresh catalogue sync is claimed, to capture new baselines.
      expect(after.syncStartedAt).not.toBeNull();
    });
  });
});
