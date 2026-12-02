import type { CampaignDetailProps } from "./props";
import type { OccurrenceRow } from "../../lib/scheduling/occurrence-view";
import { formatCount } from "../../lib/format/display";
import { SPACE } from "../../lib/ui/spacing";
import { Secondary } from "../Type";

/**
 * A repeating campaign's next 60 days of sales, each one skippable (#815, "skip-next" and
 * "per-occurrence preview"). The Preview tab previews whichever one is next: every occurrence
 * prices from the same baselines with the same rule, so the plan is the same plan.
 */
export function OccurrenceList({
  rows,
  fetcher,
  busy,
}: {
  rows: OccurrenceRow[];
  fetcher: CampaignDetailProps["fetcher"];
  busy: boolean;
}) {
  if (rows.length === 0) return <Secondary>No sale starts in the next 60 days.</Secondary>;

  const running = rows.filter((row) => !row.skipped).length;
  return (
    <s-stack gap={SPACE.item}>
      <Secondary>
        {formatCount(running)} {running === 1 ? "sale" : "sales"} in the next 60 days. The Preview tab shows what the
        next one writes; each one prices from your baselines with the same rule.
      </Secondary>
      <s-table>
        <s-table-header-row>
          <s-table-header listSlot="primary">When</s-table-header>
          <s-table-header listSlot="inline">Status</s-table-header>
          <s-table-header listSlot="secondary">
            <s-text accessibilityVisibility="exclusive">Skip</s-text>
          </s-table-header>
        </s-table-header-row>
        <s-table-body>
          {rows.map((row) => (
            <s-table-row key={row.startAt}>
              <s-table-cell>{row.when}</s-table-cell>
              <s-table-cell>
                {row.skipped ? <s-badge>Skipped</s-badge> : row.armed ? <s-badge tone="info">Next</s-badge> : "Scheduled"}
              </s-table-cell>
              <s-table-cell>
                <fetcher.Form method="post">
                  <input type="hidden" name="intent" value={row.skipped ? "unskip-occurrence" : "skip-occurrence"} />
                  <input type="hidden" name="occurrence" value={row.startAt} />
                  <s-button type="submit" variant="secondary" icon={row.skipped ? "undo" : "x-circle"} loading={busy || undefined}>
                    {row.skipped ? "Don't skip" : "Skip"}
                  </s-button>
                </fetcher.Form>
              </s-table-cell>
            </s-table-row>
          ))}
        </s-table-body>
      </s-table>
    </s-stack>
  );
}
