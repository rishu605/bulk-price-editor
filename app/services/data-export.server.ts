/**
 * Everything Anchor keeps about a store, as one download (#820, PRD A-5.5 "data export").
 *
 * The per-page exports (#819) each give one listing: a run's ledger, the baselines, the
 * activity log. A merchant leaving, auditing, or just keeping a copy wanted all of it at
 * once, and the parts no page exports at all -- a campaign's whole definition, the segments,
 * the settings -- were only readable through the app. So: a zip of
 *
 *   README.txt      what each file is, the store and when
 *   campaigns.json  every campaign as it is defined: rules, scope, schedule, markets, policies
 *   segments.json   every segment's filter, or its frozen variants
 *   settings.json   guardrails, rounding and notification settings, the timezone and the plan
 *   baselines.csv   every current baseline, as Prices → Baselines exports it
 *   runs.csv        every run: which campaign, what kind, how it ended and its counts
 *   activity.csv    the activity log, as Activity exports it
 *
 * A run's ledger -- every price it wrote -- is left to the campaign page's own export: a store
 * a year in holds millions of rows, more than one request can read. The README says so.
 */

import { strToU8, zipSync } from "fflate";

import prisma from "../db.server";
import { activity } from "./activity.server";
import { browseBaselines } from "./baseline-browser.server";
import { readSettings } from "./settings.server";
import { readPreferences } from "./notifications.server";
import { activityCsv } from "../lib/reporting/activity-csv";
import { baselinesCsv } from "../lib/reporting/baselines-csv";
import { readme, runsCsv, type ExportCounts } from "../lib/reporting/data-export";

/** Rows a page while reading a listing whole, as the per-page exports read it. */
const PAGE = 2_000;

/**
 * Past this a listing is cut short, and the README says how many were left out:
 * a download that never finishes helps nobody, and the per-page exports can narrow.
 */
export const DATA_EXPORT_ROW_LIMIT = 250_000;

export interface DataExport {
  filename: string;
  zip: Uint8Array;
  /** What each listing held, and whether it was cut. */
  counts: ExportCounts;
}

export async function exportEverything(
  shopId: string,
  shopDomain: string,
  timeZone: string,
  now: Date = new Date(),
): Promise<DataExport> {
  const [shop, campaigns, segments, runs, settings, notifications] = await Promise.all([
    prisma.shop.findUniqueOrThrow({ where: { id: shopId }, select: { planTier: true, timezone: true, installedAt: true } }),
    prisma.campaign.findMany({
      where: { shopId },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        status: true,
        priority: true,
        ruleRows: true,
        surfaces: true,
        compareAtPolicy: true,
        compareAtViolationPolicy: true,
        guardrails: true,
        guardrailViolationPolicy: true,
        filter: true,
        segmentId: true,
        rounding: true,
        practice: true,
        schedule: true,
        startAt: true,
        endAt: true,
        tagKit: true,
        autoEnroll: true,
        excludedVariantGids: true,
        note: true,
        archivedAt: true,
        createdBy: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    prisma.segment.findMany({
      where: { shopId },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, kind: true, filterAst: true, frozenVariantGids: true, createdBy: true, createdAt: true, updatedAt: true },
    }),
    // Newest first, so a store past the limit keeps its latest runs; put back in order below.
    prisma.campaignRun.findMany({
      where: { shopId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: DATA_EXPORT_ROW_LIMIT,
      select: {
        id: true,
        kind: true,
        status: true,
        occurrenceKey: true,
        writePath: true,
        plannedRows: true,
        verifiedRows: true,
        failedRows: true,
        skippedRows: true,
        startedAt: true,
        finishedAt: true,
        createdAt: true,
        campaign: { select: { id: true, name: true } },
      },
    }),
    readSettings(shopId),
    readPreferences(shopId),
  ]);
  const runTotal = runs.length < DATA_EXPORT_ROW_LIMIT ? runs.length : await prisma.campaignRun.count({ where: { shopId } });

  const baselines = await readAll((page) => browseBaselines(shopId, shopDomain, {}, page, PAGE));
  const entries = await readAll(async (page) => {
    const result = await activity(shopId, { timeZone }, page, PAGE);
    return { rows: result.entries, total: result.total };
  });

  const counts = {
    "campaigns.json": { rows: campaigns.length, total: campaigns.length },
    "segments.json": { rows: segments.length, total: segments.length },
    "baselines.csv": { rows: baselines.rows.length, total: baselines.total },
    "runs.csv": { rows: runs.length, total: runTotal },
    "activity.csv": { rows: entries.rows.length, total: entries.total },
  };

  const files: Record<string, Uint8Array> = {
    "README.txt": strToU8(readme(shopDomain, now, counts)),
    "campaigns.json": json(campaigns),
    "segments.json": json(segments),
    "settings.json": json({ store: shopDomain, timezone: shop.timezone, plan: shop.planTier, installedAt: shop.installedAt, settings, notifications }),
    "baselines.csv": csvFile(baselinesCsv(baselines.rows)),
    "runs.csv": csvFile(runsCsv([...runs].reverse())),
    "activity.csv": csvFile(activityCsv(entries.rows)),
  };

  return {
    filename: `anchor-data-${shopDomain.replace(/\.myshopify\.com$/, "")}-${now.toISOString().slice(0, 10)}.zip`,
    zip: zipSync(files, { level: 6, mtime: now }),
    counts,
  };
}

/** Every page of a listing, up to the row limit. */
async function readAll<Row>(read: (page: number) => Promise<{ rows: Row[]; total: number }>): Promise<{ rows: Row[]; total: number }> {
  const first = await read(1);
  const rows = [...first.rows];
  for (let page = 2; rows.length < Math.min(first.total, DATA_EXPORT_ROW_LIMIT); page++) {
    const next = await read(page);
    if (next.rows.length === 0) break;
    rows.push(...next.rows);
  }
  return { rows: rows.slice(0, DATA_EXPORT_ROW_LIMIT), total: first.total };
}

/** JSON with bigints as strings: prices and counts are integers JSON cannot hold exactly. */
function json(value: unknown): Uint8Array {
  return strToU8(`${JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2)}\n`);
}

/** With the byte-order mark the per-page exports carry, so Excel reads it as UTF-8. */
function csvFile(text: string): Uint8Array {
  return strToU8(`\uFEFF${text}`);
}
