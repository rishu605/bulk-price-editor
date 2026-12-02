/**
 * The calendar draws every sale of a repeating campaign in view, not only the next (#1208).
 *
 * A weekly campaign holds one occurrence in its window, and the calendar drew one bar per
 * campaign from it. Through the real `calendarFor`: each later week's sale is on its own day,
 * a skipped one is left off, and the campaign never overlaps itself -- while a later sale
 * running into another campaign is named, once.
 */

import { describe, expect, it } from "vitest";

import prisma from "../../app/db.server";
import { seriesTimes, withSkip, type RecurringWindow } from "../../app/lib/scheduling/recurrence";
import { calendarFor } from "../../app/services/calendar.server";
import { withChaos } from "../harness/scenario";

describe("chaos: a repeating campaign on the calendar (#1208)", () => {
  it("shows each week's sale, leaves off a skipped one, and names an overlap once", async () => {
    await withChaos("calendar-recurring", { catalog: { products: 2, variantsPerProduct: 1 } }, async (chaos) => {
      const { shopId, campaignId } = chaos.fixture;
      await prisma.shop.update({ where: { id: shopId }, data: { timezone: "UTC" } });

      // Mondays 09:00-17:00 from 7 Dec 2026; the 21st skipped.
      const first = { startAt: "2026-12-07T09:00:00.000Z", endAt: "2026-12-07T17:00:00.000Z" };
      const armed: RecurringWindow = {
        kind: "window",
        ...first,
        revertBufferMinutes: 5,
        zone: "UTC",
        recurrence: { freq: "WEEKLY", byDay: ["MO"], times: seriesTimes(first.startAt, first.endAt, "UTC") },
      };
      const schedule = withSkip(armed, "UTC", "2026-12-21T09:00:00.000Z", true, new Date("2026-12-01T00:00:00Z"))!;
      await prisma.campaign.update({
        where: { id: campaignId },
        data: { status: "SCHEDULED", schedule: schedule as never, startAt: new Date(first.startAt), endAt: new Date(first.endAt) },
      });

      // Another campaign over the same products for a few days that week's sale runs into.
      const other = await prisma.campaign.create({
        data: {
          shopId,
          name: "Mid-month",
          status: "SCHEDULED",
          ruleRows: (await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })).ruleRows as never,
          schedule: { kind: "window", startAt: "2026-12-13T00:00:00.000Z", endAt: "2026-12-16T00:00:00.000Z" },
          startAt: new Date("2026-12-13T00:00:00.000Z"),
          endAt: new Date("2026-12-16T00:00:00.000Z"),
        },
      });

      const december = await calendarFor(shopId, "UTC", { view: "month", on: "2026-12-01" });
      const daysWith = (id: string) => december.days.filter((day) => day.entries.some((entry) => entry.campaignId === id)).map((day) => day.date);
      expect(daysWith(campaignId), "the later sales were not drawn, or the skipped one was").toEqual(["2026-12-07", "2026-12-14", "2026-12-28"]);
      const later = december.days.find((day) => day.date === "2026-12-14")!.entries.find((entry) => entry.campaignId === campaignId)!;
      expect(later.lifecycle?.label).toBe("Scheduled — repeats");

      const pairs = december.overlaps.map((overlap) => [overlap.a.id, overlap.b.id].sort().join("|"));
      expect(pairs, "the 14 Dec sale running into Mid-month was not named, or was named twice").toEqual([[campaignId, other.id].sort().join("|")]);
      expect(december.overlaps[0]!.a.name === "Mid-month" || december.overlaps[0]!.b.name === "Mid-month").toBe(true);
    });
  });
});
