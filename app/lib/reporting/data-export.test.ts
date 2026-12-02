import { describe, expect, it } from "vitest";

import { readme, runsCsv, type RunRow } from "./data-export";

const run = (over: Partial<RunRow> = {}): RunRow => ({
  id: "run_1",
  kind: "APPLY",
  status: "COMPLETED",
  occurrenceKey: "manual",
  writePath: "SYNC",
  plannedRows: 12,
  verifiedRows: 11,
  failedRows: 1,
  skippedRows: 0,
  startedAt: new Date("2026-12-01T10:00:00Z"),
  finishedAt: null,
  createdAt: new Date("2026-12-01T09:59:00Z"),
  campaign: { id: "c1", name: "Black Friday, 20% off" },
  ...over,
});

describe("the whole-store export's text files (#820)", () => {
  it("lists a run with its campaign, how it ended and its counts", () => {
    const [header, row] = runsCsv([run()]).trim().split("\n");
    // Every cell quoted, as every export here writes them (`toCsv`).
    const cells = (line: string) => line.slice(1, -1).split('","');
    expect(cells(header!)).toEqual(["Campaign", "Campaign ID", "Run ID", "Kind", "Status", "Occurrence", "Write path", "Planned", "Verified", "Failed", "Skipped", "Created", "Started", "Finished"]);
    expect(cells(row!)).toEqual(["Black Friday, 20% off", "c1", "run_1", "APPLY", "COMPLETED", "manual", "SYNC", "12", "11", "1", "0", "2026-12-01T09:59:00.000Z", "2026-12-01T10:00:00.000Z", ""]);
  });

  it("says what each file holds, and which were cut short", () => {
    const text = readme("boltify-apps.myshopify.com", new Date("2026-12-03T10:00:00Z"), {
      "baselines.csv": { rows: 250_000, total: 260_000 },
      "runs.csv": { rows: 4, total: 4 },
    });
    expect(text).toContain("Anchor data export for boltify-apps.myshopify.com, made 2026-12-03T10:00:00.000Z.");
    expect(text).toContain("baselines.csv   Every current baseline, as Prices > Baselines exports it (250000). Only 250000 of 260000 fit; export the rest from that page.");
    expect(text).toContain("runs.csv        Every run: its campaign, kind, how it ended and its counts (4).");
    expect(text).toContain("Runs tab");
  });
});
