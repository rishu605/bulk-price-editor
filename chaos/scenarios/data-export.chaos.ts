/**
 * Settings → Your data: everything Anchor keeps about a store, as one zip (#820, PRD A-5.5).
 *
 * Through the real `exportEverything` against a store that has run a campaign: every file is
 * there, each holds what it says, and a definition comes back whole.
 */

import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";

import prisma from "../../app/db.server";
import { exportEverything } from "../../app/services/data-export.server";
import { withChaos } from "../harness/scenario";

describe("chaos: a store's whole data export (#820)", () => {
  it("holds every campaign, segment, baseline, run and activity entry, readable as it says", async () => {
    await withChaos("data-export", { catalog: { products: 3, variantsPerProduct: 2 }, percent: -15 }, async (chaos) => {
      const { shopId, domain, campaignId, variantGids } = chaos.fixture;
      await prisma.segment.create({ data: { shopId, name: "Winter", filterAst: { groups: [{ conditions: [{ field: "tag", value: "winter" }] }] } } });
      await chaos.apply();

      const exported = await exportEverything(shopId, domain, "America/New_York", new Date("2026-12-03T10:00:00Z"));
      expect(exported.filename).toMatch(/^anchor-data-.+-2026-12-03\.zip$/);

      const files = unzipSync(exported.zip);
      expect(Object.keys(files).sort()).toEqual([
        "README.txt",
        "activity.csv",
        "baselines.csv",
        "campaigns.json",
        "runs.csv",
        "segments.json",
        "settings.json",
      ]);
      const text = (name: string) => strFromU8(files[name]!).replace(/^\uFEFF/, "");
      const lines = (name: string) => text(name).trim().split("\n");

      // A campaign's whole definition, not a summary of it.
      const campaigns = JSON.parse(text("campaigns.json"));
      expect(campaigns).toHaveLength(1);
      expect(campaigns[0]).toMatchObject({ id: campaignId, status: "ACTIVE" });
      expect(JSON.stringify(campaigns[0].ruleRows)).toContain("-15");
      expect(campaigns[0].filter ?? campaigns[0].schedule).toBeTruthy();

      expect(JSON.parse(text("segments.json")).map((segment: { name: string }) => segment.name)).toEqual(["Winter"]);
      expect(JSON.parse(text("settings.json"))).toMatchObject({ store: domain, plan: expect.any(String) });

      // One row per current baseline and per run, under a header; the activity log as Activity exports it.
      expect(lines("baselines.csv")).toHaveLength(variantGids.length + 1);
      expect(lines("runs.csv")).toHaveLength(2);
      expect(lines("runs.csv")[1]).toContain("APPLY");
      expect(lines("activity.csv").length).toBeGreaterThan(1);
      // Opens as UTF-8 in Excel, as the per-page exports do: the byte-order mark's bytes, which a
      // decoder would quietly consume.
      expect([...files["baselines.csv"]!.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);

      const readme = text("README.txt");
      expect(readme).toContain(domain);
      expect(readme).toContain(`baselines.csv   Every current baseline, as Prices > Baselines exports it (${variantGids.length})`);
      expect(readme).not.toContain("fit; export the rest");
      expect(exported.counts["runs.csv"]).toEqual({ rows: 1, total: 1 });
    });
  });
});
