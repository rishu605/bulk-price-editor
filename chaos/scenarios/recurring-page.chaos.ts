/**
 * A repeating campaign made in the editor and run from its page (#815): the Repeats fields
 * become its rule, its page lists the next 60 days' sales, Skip and Don't skip move the
 * armed one, and Edit dates keeps the rule. Through the editor's and the campaign page's own
 * actions and loader, against the fake Shopify.
 */

import { describe, expect, it, vi } from "vitest";

import prisma from "../../app/db.server";
import { parseSchedule } from "../../app/lib/scheduling/window";
import { WEEKDAYS, weekdayOf } from "../../app/lib/scheduling/recurrence-rule";
import type { RecurringWindow } from "../../app/lib/scheduling/recurrence";
import type { OccurrenceRow } from "../../app/lib/scheduling/occurrence-view";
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

const DAY = 24 * 60 * 60_000;
/** A local date in UTC, `days` from today. */
const dateIn = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

function formOf(fields: Record<string, string | string[]>): FormData {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) for (const one of [value].flat()) body.append(key, one);
  return body;
}

async function create(fields: Record<string, string | string[]>) {
  const { action } = await import("../../app/routes/app.campaigns.new");
  const { ANCHOR_ERROR } = await import("../../app/lib/errors/guard.server");
  try {
    return (await action({
      request: new Request("https://example.invalid/app/campaigns/new", {
        method: "POST",
        body: formOf({ ruleKind: "percent-change", ruleValue: "-10", ...fields }),
      }),
      params: {},
      context: {},
    } as never)) as Response;
  } catch (thrown) {
    return (thrown as { data?: Record<string, { userMessage?: string }> }).data?.[ANCHOR_ERROR];
  }
}

async function press(campaignId: string, fields: Record<string, string>) {
  const { action } = await import("../../app/routes/app.campaigns.$id");
  return (await action({
    request: new Request(`https://example.invalid/app/campaigns/${campaignId}`, { method: "POST", body: formOf(fields) }),
    params: { id: campaignId },
    context: {},
  } as never)) as { ok: boolean; message: string };
}

async function page(campaignId: string) {
  const { loader } = await import("../../app/routes/app.campaigns.$id");
  return (await loader({
    request: new Request(`https://example.invalid/app/campaigns/${campaignId}`),
    params: { id: campaignId },
    context: {},
  } as never)) as { occurrences: OccurrenceRow[] | null; scheduleText: string };
}

const armed = async (campaignId: string) =>
  parseSchedule((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).schedule) as RecurringWindow;

describe("chaos: a repeating campaign from the editor and its page (#815)", () => {
  it("is made from the Repeats fields, lists its sales, skips one, and keeps its rule through new dates", async () => {
    await withChaos("recurring-page", { catalog: { products: 2, variantsPerProduct: 1 }, percent: -10 }, async (chaos) => {
      const { shopId, domain } = chaos.fixture;
      pending = { shop: domain };
      endpoint = chaos.server.endpoint();
      await prisma.shop.update({ where: { id: shopId }, data: { timezone: "UTC" } });
      const first = dateIn(2);
      const dates = { startDate: first, startTime: "09:00", endDate: first, endTime: "17:00" };

      // A rule that disagrees with the first sale is refused, naming what to change.
      const otherDay = WEEKDAYS.find((day) => day !== weekdayOf(first))!;
      const wrong = (await create({ name: "Wrong day", ...dates, repeat: "weekly", repeatDay: [otherDay] })) as { userMessage?: string };
      expect(wrong.userMessage).toMatch(/^The first sale is on a .*, but it repeats on .*Nothing was created\.$/);

      const created = (await create({ name: "Weekly flash", ...dates, repeat: "weekly", repeatUntil: dateIn(60) })) as Response;
      expect(created.headers.get("Location"), "the repeating campaign was not created").toMatch(/^\/app\/campaigns\//);
      const campaign = await prisma.campaign.findFirstOrThrow({ where: { shopId, name: "Weekly flash" } });
      expect(campaign.status).toBe("SCHEDULED");
      const rule = (await armed(campaign.id)).recurrence;
      expect(rule).toMatchObject({ freq: "WEEKLY", until: dateIn(60), times: { firstDate: first, start: "09:00", end: "17:00", endDays: 0 } });

      // Its page lists the sales in the next 60 days, the first one armed.
      const listed = await page(campaign.id);
      expect(listed.scheduleText).toMatch(/^Repeats every \w+day, until /);
      expect(listed.occurrences!.length).toBeGreaterThanOrEqual(8);
      expect(listed.occurrences![0]).toMatchObject({ startAt: `${first}T09:00:00.000Z`, armed: true, skipped: false });

      // Skip the first: the second is armed. Don't skip: the first is back.
      const skipped = await press(campaign.id, { intent: "skip-occurrence", occurrence: `${first}T09:00:00.000Z` });
      expect(skipped.ok, skipped.message).toBe(true);
      expect((await armed(campaign.id)).startAt).toBe(`${dateIn(9)}T09:00:00.000Z`);
      expect((await page(campaign.id)).occurrences![0]).toMatchObject({ skipped: true, armed: false });
      const back = await press(campaign.id, { intent: "unskip-occurrence", occurrence: `${first}T09:00:00.000Z` });
      expect(back.ok, back.message).toBe(true);
      expect((await armed(campaign.id)).startAt).toBe(`${first}T09:00:00.000Z`);

      // New dates a week later, same weekday, new hours: the rule is kept at the new times.
      const later = dateIn(9);
      const moved = await press(campaign.id, { intent: "reschedule", startDate: later, startTime: "10:00", endDate: later, endTime: "12:00" });
      expect(moved.ok, moved.message).toBe(true);
      const kept = await armed(campaign.id);
      expect(kept.recurrence).toMatchObject({ freq: "WEEKLY", byDay: rule.byDay, until: dateIn(60), times: { firstDate: later, start: "10:00", end: "12:00" } });
      // On another weekday the kept rule no longer fits the first sale, and nothing moves.
      const offDay = await press(campaign.id, { intent: "reschedule", startDate: dateIn(10), startTime: "10:00", endDate: dateIn(10), endTime: "12:00" });
      expect(offDay.ok).toBe(false);
      expect(offDay.message).toMatch(/The dates were not changed\.$/);
      expect((await armed(campaign.id)).startAt).toBe(kept.startAt);
    });
  });
});
