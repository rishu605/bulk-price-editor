/**
 * Each staff member's own email notifications (#820, PRD A-4.7 "per-user preferences").
 *
 * The store's one address keeps getting exactly what it chose. Beside it, each person who
 * saved an address of their own gets what they chose, once per address, and the store's
 * outcome is still what `notify` reports. Through the real `notify`, `sendDueDigests` and
 * `sendStaffTestEmail` against a real database; only the mail provider is stubbed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import prisma from "../../app/db.server";
import { sendDueDigests } from "../../app/services/digest.server";
import {
  DEFAULT_PREFERENCES,
  deliveriesByRun,
  notify,
  recentDeliveries,
  sendStaffTestEmail,
  writePreferences,
} from "../../app/services/notifications.server";
import { readStaffPreferences, writeStaffPreferences, type StaffPreferences } from "../../app/services/staff-notifications.server";
import type { RunNotification } from "../../app/lib/notifications/templates";
import { withChaos } from "../harness/scenario";

const sentTo: string[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  sentTo.length = 0;
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("NOTIFICATION_FROM_EMAIL", "anchor@mail.example.com");
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.resend.com/")) {
      sentTo.push(...(JSON.parse(String(init?.body)).to as string[]));
      return new Response("{}", { status: 200 });
    }
    return realFetch(input, init);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const partial = (campaignId: string): RunNotification => ({
  kind: "run-partial",
  campaignId,
  campaignName: "Black Friday",
  counts: { verified: 3, skipped: 0, clamped: 0, failed: 1, unverified: 0 },
});

const choices = (email: string, over: Partial<StaffPreferences> = {}): StaffPreferences => ({
  email,
  onCompletion: false,
  onPartialOrFailure: true,
  onDrift: true,
  onRevert: true,
  weeklyDigest: false,
  ...over,
});

const DAY = 24 * 60 * 60_000;

describe("chaos: each staff member's own emails (#820)", () => {
  it("go to everyone who asked, once per address, beside the store's", async () => {
    await withChaos("staff-notifications", { catalog: { products: 1, variantsPerProduct: 1 } }, async (chaos) => {
      const { shopId, campaignId } = chaos.fixture;
      await writePreferences(shopId, { ...DEFAULT_PREFERENCES, email: "ops@shop.com", onRevert: false });
      await writeStaffPreferences(shopId, "staff:1", choices("ana@shop.com"));
      await writeStaffPreferences(shopId, "staff:2", choices("ben@shop.com", { onPartialOrFailure: false }));
      // The store's own address, in other case: sent once, not twice.
      await writeStaffPreferences(shopId, "staff:3", choices("OPS@shop.com"));
      // Not a person: nothing is kept for the shop domain a token without a subject gives.
      await writeStaffPreferences(shopId, "boltify.myshopify.com", choices("nobody@shop.com"));

      const result = await notify(shopId, partial(campaignId), { runId: "run_1" });
      expect(result, "notify no longer reports the store address's outcome").toMatchObject({ sent: true, to: "ops@shop.com" });
      expect(sentTo).toEqual(["ops@shop.com", "ana@shop.com"]);

      // A kind the store switched off still reaches the people who want it, the store's
      // address included when a person saved it as their own.
      sentTo.length = 0;
      const reverted = await notify(
        shopId,
        { ...partial(campaignId), kind: "revert-completed" },
        { runId: "run_2" },
      );
      expect(reverted).toMatchObject({ sent: false, reason: "muted" });
      expect(sentTo).toEqual(["ana@shop.com", "ben@shop.com", "OPS@shop.com"]);

      // The run history says somebody was told; Settings' store panel keeps to the store's address.
      const byRun = await deliveriesByRun(shopId, campaignId, new Date(Date.now() - DAY));
      expect(byRun.get("run_1")).toMatchObject({ outcome: "sent", to: "ops@shop.com", audience: "store" });
      expect(byRun.get("run_2")).toMatchObject({ outcome: "sent", audience: "staff" });
      expect((await recentDeliveries(shopId)).every((delivery) => delivery.audience === "store")).toBe(true);
      expect((await recentDeliveries(shopId, 25, "ana@shop.com")).map((delivery) => delivery.kind)).toEqual([
        "revert-completed",
        "run-partial",
      ]);

      // A test goes to the person's own saved address, at most once in thirty seconds.
      sentTo.length = 0;
      expect(await sendStaffTestEmail(shopId, "boltify", "staff:2")).toMatchObject({ ok: true });
      expect(sentTo).toEqual(["ben@shop.com"]);
      expect(await sendStaffTestEmail(shopId, "boltify", "staff:2")).toMatchObject({ ok: false });
      expect(await sendStaffTestEmail(shopId, "boltify", "staff:9")).toMatchObject({ ok: false });

      // Each change is the person's own, in the activity log; blank removes theirs only.
      await writeStaffPreferences(shopId, "staff:1", null);
      expect(await readStaffPreferences(shopId, "staff:1")).toBeNull();
      expect(await readStaffPreferences(shopId, "staff:2")).not.toBeNull();
      const logged = await prisma.auditLogEntry.findMany({
        where: { shopId, action: { startsWith: "settings.notifications.mine" } },
        select: { actor: true, action: true },
      });
      expect(logged.filter((entry) => entry.actor === "staff:1").map((entry) => entry.action).sort()).toEqual([
        "settings.notifications.mine",
        "settings.notifications.mine_removed",
      ]);
      expect(await prisma.staffNotificationPreference.count({ where: { shopId } })).toBe(2);
    });
  });

  it("send the weekly summary to a person who wants it when the store's address does not", async () => {
    await withChaos("staff-digest", { catalog: { products: 1, variantsPerProduct: 1 } }, async (chaos) => {
      const { shopId } = chaos.fixture;
      await writePreferences(shopId, { ...DEFAULT_PREFERENCES, email: "ops@shop.com", weeklyDigest: false });
      await writeStaffPreferences(shopId, "staff:1", choices("ana@shop.com", { weeklyDigest: true }));

      // A week after turning it on, not the next tick (#713).
      await sendDueDigests(new Date(Date.now() + 6 * DAY));
      expect(sentTo).toEqual([]);
      await sendDueDigests(new Date(Date.now() + 7 * DAY + 60_000));
      expect(sentTo).toEqual(["ana@shop.com"]);
      expect(await prisma.auditLogEntry.count({ where: { shopId, action: "notification.digest" } })).toBe(1);

      // Nobody wanting it, nothing is sent.
      await writeStaffPreferences(shopId, "staff:1", choices("ana@shop.com", { weeklyDigest: false }));
      sentTo.length = 0;
      await sendDueDigests(new Date(Date.now() + 30 * DAY));
      expect(sentTo).toEqual([]);
    });
  });
});
