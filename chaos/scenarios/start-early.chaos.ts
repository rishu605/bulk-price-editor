/**
 * Start early and the short-window warning (#829).
 *
 * A campaign saved with Start early begins applying ahead of its start by the store's own run
 * rate, so its prices are live at the time advertised; and a window shorter than the runs it
 * needs is saved, with the campaign page saying what that means. Through the editor's action,
 * the campaign page's loader and the real tick, against the fake Shopify, with this store's
 * run history written as its runs would have left it.
 */

import { describe, expect, it, vi } from "vitest";

import prisma from "../../app/db.server";
import { parseSchedule } from "../../app/lib/scheduling/window";
import { tick } from "../../app/services/scheduler.server";
import { chaosAdminContext } from "../harness/http-client";
import { fixtureAdminClient, withChaos } from "../harness/scenario";

let pending = { shop: "" };
let endpoint = "";

vi.mock("../../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({ session: { shop: pending.shop }, sessionToken: undefined, admin: chaosAdminContext(endpoint) }),
  },
}));

vi.mock("../../app/services/admin-client.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/services/admin-client.server")>();
  return { ...actual, adminClientForShop: async (domain: string) => fixtureAdminClient(domain, endpoint) };
});

const MINUTE = 60_000;
const at = (ms: number) => new Date(ms).toISOString();

function formOf(fields: Record<string, string>): FormData {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return body;
}

describe("chaos: Start early and a window shorter than its runs (#829)", () => {
  it("applies ahead of the start by the store's rate, and warns about a short window on the page", async () => {
    await withChaos("start-early", { catalog: { products: 2, variantsPerProduct: 1 }, percent: -10 }, async (chaos) => {
      const { shopId, domain, campaignId: earlier, variantGids, baseline } = chaos.fixture;
      pending = { shop: domain };
      endpoint = chaos.server.endpoint();
      await prisma.shop.update({ where: { id: shopId }, data: { timezone: "UTC" } });

      // Two finished runs of 1,000 prices in two minutes each: 500 a minute.
      for (const [i, minutes] of [[1, 2], [2, 2]] as const) {
        const finished = Date.now() - i * 60 * MINUTE;
        await prisma.campaignRun.create({
          data: {
            shopId,
            campaignId: earlier,
            kind: "APPLY",
            status: "COMPLETED",
            occurrenceKey: `history-${i}`,
            verifiedRows: 1_000,
            startedAt: new Date(finished - minutes * MINUTE),
            finishedAt: new Date(finished),
          },
        });
      }

      // A sale from the top of the hour after next, for a minute, starting early.
      const start = Math.ceil((Date.now() + 61 * MINUTE) / (60 * MINUTE)) * 60 * MINUTE;
      const date = at(start).slice(0, 10);
      const time = at(start).slice(11, 16);
      const end = at(start + MINUTE);
      const { action } = await import("../../app/routes/app.campaigns.new");
      const created = (await action({
        request: new Request("https://example.invalid/app/campaigns/new", {
          method: "POST",
          body: formOf({
            name: "Early flash",
            ruleKind: "percent-change",
            ruleValue: "-10",
            startDate: date,
            startTime: time,
            endDate: end.slice(0, 10),
            endTime: end.slice(11, 16),
            startEarly: "on",
          }),
        }),
        params: {},
        context: {},
      } as never)) as Response;
      expect(created.headers.get("Location")).toMatch(/^\/app\/campaigns\//);
      const campaign = await prisma.campaign.findFirstOrThrow({ where: { shopId, name: "Early flash" } });
      // Two prices at 500 a minute: one minute, and a quarter again, rounded up.
      expect(parseSchedule(campaign.schedule)).toMatchObject({ startEarly: true, applyLeadMinutes: 2 });

      // Its page says it starts early, and that a one-minute window is shorter than its runs.
      const { loader } = await import("../../app/routes/app.campaigns.$id");
      const page = (await loader({
        request: new Request(`https://example.invalid/app/campaigns/${campaign.id}`),
        params: { id: campaign.id },
        context: {},
      } as never)) as { scheduleText: string; warnings: string[] };
      expect(page.scheduleText).toContain("Applying begins about 2 minutes before the start");
      expect(page.warnings.some((warning) => warning.startsWith("On this store, runs have written about 500 prices a minute"))).toBe(true);

      // Not three minutes before; two minutes before, it applies -- under its start's own key.
      await prisma.campaign.update({ where: { id: earlier }, data: { status: "CANCELLED" } });
      await tick(new Date(start - 3 * MINUTE));
      expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe("SCHEDULED");
      await tick(new Date(start - 2 * MINUTE + 1_000));
      expect((await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } })).status).toBe("ACTIVE");
      for (const gid of variantGids) expect(chaos.fake.priceOf(gid)).toBe(((baseline.get(gid)! * 0.9) / 100).toFixed(2));
      const apply = await prisma.campaignRun.findFirstOrThrow({ where: { campaignId: campaign.id, kind: "APPLY" } });
      expect(apply.occurrenceKey).toBe(`APPLY@${at(start)}`);
    });
  });
});
