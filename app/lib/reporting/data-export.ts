/**
 * The parts of the whole-store export (#820) that are text built from rows: the runs listing
 * and the README. Here rather than in the service so they are tested without a database.
 */

import { toCsv } from "./csv";

/** What each file of the export held, against how many there were. */
export type ExportCounts = Record<string, { rows: number; total: number }>;

export type RunRow = {
  id: string;
  kind: string;
  status: string;
  occurrenceKey: string;
  writePath: string | null;
  plannedRows: number;
  verifiedRows: number;
  failedRows: number;
  skippedRows: number;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  campaign: { id: string; name: string };
};

export function runsCsv(runs: readonly RunRow[]): string {
  const at = (date: Date | null) => (date ? date.toISOString() : "");
  return toCsv(
    ["Campaign", "Campaign ID", "Run ID", "Kind", "Status", "Occurrence", "Write path", "Planned", "Verified", "Failed", "Skipped", "Created", "Started", "Finished"],
    runs.map((run) => [
      run.campaign.name,
      run.campaign.id,
      run.id,
      run.kind,
      run.status,
      run.occurrenceKey,
      run.writePath ?? "",
      String(run.plannedRows),
      String(run.verifiedRows),
      String(run.failedRows),
      String(run.skippedRows),
      at(run.createdAt),
      at(run.startedAt),
      at(run.finishedAt),
    ]),
  );
}

export function readme(shopDomain: string, now: Date, counts: ExportCounts): string {
  const line = (file: string, what: string) => {
    const count = counts[file];
    // Baselines come in title order, activity and runs newest first: what is cut is the end
    // of each, and that page's own export, narrowed, has the rest.
    const cut = count && count.rows < count.total ? ` Only ${count.rows} of ${count.total} fit; export the rest from that page.` : "";
    return `${file.padEnd(16)}${what}${count ? ` (${count.rows})` : ""}.${cut}`;
  };
  return [
    `Anchor data export for ${shopDomain}, made ${now.toISOString()}.`,
    "",
    line("campaigns.json", "Every campaign as it is defined: rules, scope, schedule, markets and policies"),
    line("segments.json", "Every segment's filter, or the variants it froze"),
    line("settings.json", "Guardrails, rounding, notification settings, the timezone and the plan"),
    line("baselines.csv", "Every current baseline, as Prices > Baselines exports it"),
    line("runs.csv", "Every run: its campaign, kind, how it ended and its counts"),
    line("activity.csv", "The activity log, as Activity exports it"),
    "",
    "Prices are in each currency's smallest unit in the JSON files (cents, for USD), and as",
    "written in the CSV files. A run's ledger, every price it wrote, is exported from the",
    "campaign's Runs tab: a store's whole history can be more rows than one file holds.",
    "",
  ].join("\n");
}
