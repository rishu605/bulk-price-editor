/**
 * A weekly campaign runs three consecutive occurrences on its own (#815, E14).
 *
 * #152's criterion: "Three consecutive weekly occurrences run correctly under staging clock
 * tests". Here under the scheduler's clock: the real `tick`, the real runs and the fake
 * Shopify, with `now` moved a week at a time. Each occurrence applies at its start, reverts
 * at its end, and the campaign moves on to the next -- with its own run keys, so no
 * occurrence is mistaken for another. Then a skipped occurrence does not run, and one the
 * scheduler was down for the whole of is passed over rather than started late.
 */

import { describe, expect, it, vi } from "vitest";

import prisma from "../../app/db.server";
import { seriesTimes, withSkip, type RecurringWindow } from "../../app/lib/scheduling/recurrence";
import { weekdayOf } from "../../app/lib/scheduling/recurrence-rule";
import { parseSchedule } from "../../app/lib/scheduling/window";
import { fixtureAdminClient, withChaos } from "../harness/scenario";

let endpoint = "";
vi.mock("../../app/services/admin-client.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/services/admin-client.server")>();
  return { ...actual, adminClientForShop: async (domain: string) => fixtureAdminClient(domain, endpoint) };
});

const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;

describe("chaos: a weekly campaign (#815)", () => {
  it("runs three consecutive occurrences, skips one, and passes over one it missed", async () => {
    await withChaos("recurring-weekly", { catalog: { products: 2, variantsPerProduct: 1 }, percent: -10 }, async (chaos) => {
      const { shopId, campaignId, variantGids, baseline } = chaos.fixture;
      endpoint = chaos.server.endpoint();
      const { tick } = await import("../../app/services/scheduler.server");

      // Every week at this minute, for 40 minutes, in UTC: the first occurrence began a minute ago.
      const first = new Date(Math.floor(Date.now() / MINUTE) * MINUTE - MINUTE);
      const end = new Date(first.getTime() + 40 * MINUTE);
      const times = seriesTimes(first.toISOString(), end.toISOString(), "UTC");
      const schedule: RecurringWindow = {
        kind: "window",
        startAt: first.toISOString(),
        endAt: end.toISOString(),
        revertBufferMinutes: 5,
        zone: "UTC",
        recurrence: { freq: "WEEKLY", byDay: [weekdayOf(times.firstDate)], times },
      };
      await prisma.campaign.update({ where: { id: campaignId }, data: { status: "SCHEDULED", schedule: schedule as never, startAt: first, endAt: end } });

      const status = async () => (await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).status;
      const armed = async () => parseSchedule((await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).schedule) as RecurringWindow;
      const onSale = () => variantGids.every((gid) => chaos.fake.priceOf(gid) === ((baseline.get(gid)! * 0.9) / 100).toFixed(2));
      const atBaseline = () => variantGids.every((gid) => chaos.fake.priceOf(gid) === (baseline.get(gid)! / 100).toFixed(2));

      for (let week = 0; week < 3; week++) {
        const start = first.getTime() + week * WEEK;
        expect((await armed()).startAt, `week ${week + 1} was not the occurrence armed`).toBe(new Date(start).toISOString());

        await tick(new Date(start + MINUTE));
        expect(await status(), `week ${week + 1} did not start`).toBe("ACTIVE");
        expect(onSale()).toBe(true);

        // Reverting begins five minutes before the end.
        await tick(new Date(start + 36 * MINUTE));
        expect(await status(), `week ${week + 1} did not end`).toBe("COMPLETED");
        expect(atBaseline()).toBe(true);

        await tick(new Date(start + 37 * MINUTE));
        expect(await status(), `week ${week + 1} did not move on to the next`).toBe("SCHEDULED");
      }

      // Each occurrence ran under its own keys, once each.
      const runs = await prisma.campaignRun.findMany({ where: { campaignId }, orderBy: { createdAt: "asc" }, select: { kind: true, status: true, occurrenceKey: true } });
      expect(runs.map((run) => `${run.kind} ${run.status} ${run.occurrenceKey}`)).toEqual(
        [0, 1, 2].flatMap((week) => {
          const start = new Date(first.getTime() + week * WEEK).toISOString();
          const stop = new Date(first.getTime() + week * WEEK + 40 * MINUTE).toISOString();
          return [`APPLY COMPLETED APPLY@${start}`, `REVERT COMPLETED REVERT@${stop}`];
        }),
      );
      const moves = await prisma.auditLogEntry.count({ where: { shopId, entityId: campaignId, action: "campaign.transition", after: { path: ["reason"], string_starts_with: "repeats: next occurrence" } } });
      expect(moves).toBe(3);

      // The fourth is skipped: the window moves to the fifth, and week four's start runs nothing.
      const fourth = first.getTime() + 3 * WEEK;
      const skipped = withSkip(await armed(), "UTC", new Date(fourth).toISOString(), true, new Date(fourth - 60 * MINUTE))!;
      await prisma.campaign.update({ where: { id: campaignId }, data: { schedule: skipped as never, startAt: new Date(skipped.startAt), endAt: new Date(skipped.endAt) } });
      await tick(new Date(fourth + MINUTE));
      expect(await status()).toBe("SCHEDULED");
      expect(atBaseline(), "a skipped occurrence put prices on sale").toBe(true);
      expect((await armed()).startAt).toBe(new Date(first.getTime() + 4 * WEEK).toISOString());

      // The scheduler is down for the whole of the fifth: it is passed over, not started late.
      const fifth = first.getTime() + 4 * WEEK;
      await tick(new Date(fifth + 2 * 60 * MINUTE));
      expect(await status()).toBe("SCHEDULED");
      expect(atBaseline()).toBe(true);
      expect((await armed()).startAt).toBe(new Date(first.getTime() + 5 * WEEK).toISOString());
      const note = await prisma.auditLogEntry.findFirst({
        where: { shopId, entityId: campaignId, after: { path: ["reason"], string_starts_with: "Missed the occurrence" } },
      });
      expect(note, "a missed occurrence was passed over without a word").not.toBeNull();
      expect(await prisma.campaignRun.count({ where: { campaignId } })).toBe(6);
    });
  });
});
