import type { useFetcher } from "react-router";
import { Blank } from "../Blank";

import { formatCount } from "../../lib/format/display";
import { humanise } from "../../lib/format/label";
import { ActionRow } from "../ActionRow";
import { EmptyState, NoMatches } from "../AsyncState";
import { FilterForm } from "../FilterForm";
import { TabBar } from "../TabBar";
import { SPACE } from "../../lib/ui/spacing";
import { archivedTone } from "../../lib/campaigns/archive-warning";
import type { listCampaigns, CampaignFilters } from "../../services/campaigns/list.server";

type List = Awaited<ReturnType<typeof listCampaigns>>;

type LastRun = NonNullable<List["campaigns"][number]["lastRun"]>;

/**
 * What the campaign's latest run did, in one line. While its bulk operation's results are
 * unread the run's own counts are zero, and "0 verified" over an hour of prices going live
 * read as nothing happening (#832). So it says how far Shopify has got while a run is
 * polling, and how many were sent once nothing is -- a count nobody is updating would
 * read "0 of 4" long after Shopify finished.
 *
 * A run still going reads "In progress" (#829), with what it can say so far: how far
 * Shopify has got, how many prices it is writing, or that it is still being prepared. Its
 * own counts are filled in when it finishes, so "Executing · 0 verified" read as nothing
 * happening, and before its row existed the list showed the last attempt's failure instead.
 */
function describeLastRun(run: LastRun): string {
  const sent = run.atShopify;
  const counts = sent
    ? sent.live
      ? `${formatCount(sent.done)} of ${formatCount(sent.of)} at Shopify`
      : `${formatCount(sent.of)} sent to Shopify`
    : run.inProgress
      ? run.planned > 0
        ? `${formatCount(run.planned)} ${run.planned === 1 ? "price" : "prices"} to write`
        : "preparing"
      : `${run.verified} verified${run.failed > 0 ? `, ${run.failed} failed` : ""}`;
  return `${humanise(run.kind)} · ${run.inProgress ? "In progress" : humanise(run.status)} · ${counts}`;
}

/** The status filters. "Needs a decision" is not a status — it spans several. */
const STATUSES = [
  { value: "", label: "All" },
  { value: "attention", label: "Needs a decision" },
  { value: "DRAFT", label: "Draft" },
  { value: "SCHEDULED", label: "Scheduled" },
  { value: "ACTIVE", label: "Active" },
  { value: "COMPLETED", label: "Completed" },
];

/**
 * Where the count of archived campaigns still running lands (#748). Drawn only while it is
 * the filter, so the page says what it is showing; it is not a seventh way to browse.
 */
const LIVE = { value: "live", label: "Live or scheduled" };

/**
 * The campaigns list.
 *
 * Gains what an index needs and had none of: search, status filters, and paging. The
 * page previously loaded every campaign a shop had ever created, unpaged — fine at
 * twelve, not at a few hundred, and the row that needs a decision is the one that gets
 * lost first.
 *
 * ## The order of the controls
 *
 * Status, then search, then rows. The status tabs choose a set; the search narrows the set
 * that was chosen. Written the other way round — as it was — the search box sits above the
 * thing that decides what it is searching, and reads as searching all campaigns.
 *
 * They are laid out on the card's section rhythm, so the two controls and the table are
 * three separately readable blocks rather than one run of stuff. The previous version set
 * no rhythm at all and let the filters land directly under the Search button, close enough
 * to read as part of it.
 *
 * ## Why the statuses are a tab bar and not a row of pills
 *
 * They were a row of pills for one iteration, on the reasoning that two tab bars on one
 * page — list-versus-calendar above, all-versus-draft here — would be two identical
 * controls answering different questions. Rendered, that was the smaller problem: six
 * bordered pills do not fit the column beside the aside, so "Completed" wrapped onto a
 * line of its own, and a filled pill next to an outlined one is a weak enough "selected"
 * signal that the row read as six buttons rather than one choice.
 *
 * Tabs are text and an underline. They fit, and the underline is unambiguous. The two bars
 * are told apart by where they are — one above the card on the page's grey, one inside the
 * card — and by the glyphs the view switcher carries, which is how the admin's own index
 * pages do it.
 */
export function CampaignListView({
  list,
  filters,
  linkTo,
  fetcher,
}: {
  list: List;
  filters: CampaignFilters;
  linkTo: (next: Record<string, string>) => string;
  /**
   * The route's fetcher, for the one control here that writes.
   *
   * Handed down rather than reached for, the same way the campaign page's sections take
   * theirs. A component that calls `useFetcher` itself cannot be rendered outside a data
   * router, which is how every one of these is tested — and the hook would tie a
   * presentational component to the route that happens to own it today.
   */
  fetcher: Pick<ReturnType<typeof useFetcher>, "Form">;
}) {
  const filtered = Boolean(filters.q || filters.status);

  return (
    <s-section>
      <s-stack direction="block" gap={SPACE.section}>
        <TabBar
          label="Campaigns by status"
          tabs={(filters.status === "live" ? [...STATUSES, LIVE] : STATUSES).map((status) => ({
            label: status.label,
            href: linkTo({ status: status.value }),
            current: status.value === filters.status,
            // The one count worth carrying on a filter: it is the reason to press it, and
            // it is counted across the shop rather than the filtered page, so an unrelated
            // filter cannot hide a campaign that needs a decision.
            badge: status.value === "attention" ? list.attentionCount : undefined,
          }))}
        />

        {/* Search and the archive on one row.

            They were two, stacked, so the card opened with a tab bar, a search bar and a
            lone tertiary button on a line of its own before the first campaign. Both are
            ways of narrowing what the list shows, and neither needed a row of its own.

            FilterForm rather than a native form element: a plain GET submit replaces the
            whole query string, including the `host` and `id_token` App Bridge put there,
            and the merchant gets a blank page with nothing in the console. It also merges
            rather than replaces, so the view and status already in the URL survive a
            search. */}
        <FilterForm fields={["q"]}>
          {/* A grid, not an inline stack. The stack put the button *after* a field that
              takes the full width, so it wrapped onto its own line and sat under the
              field's left edge looking like an orphan. Here the field takes what is left
              and the two buttons take what they need, on one baseline. */}
          <s-grid gridTemplateColumns="1fr auto auto" gap={SPACE.item} alignItems="center">
            <s-search-field
              name="q"
              label="Search campaigns"
              // The label is the placeholder's job here. Rendered above the field it
              // pushed the field down relative to the button beside it, and a labelled
              // box that already says "Search by name" inside it says it twice.
              labelAccessibilityVisibility="exclusive"
              value={filters.q}
              placeholder="Search campaigns by name"
            />
            <s-button type="submit" icon="search">
              Search
            </s-button>
            {/* Not a seventh status tab. Archiving is a filing decision and the tabs are
                the lifecycle; folding them together would mean giving up the status
                filter to look in the archive, and "archived" would have to claim to be a
                state a campaign can be in. A merchant looking for an archived campaign is
                usually looking for a finished one, so both controls have to work at
                once. */}
            <s-button
              variant="tertiary"
              icon="archive"
              href={linkTo({ archived: filters.archived ? "" : "1" })}
            >
              {filters.archived ? "Show active" : "Show archived"}
            </s-button>
          </s-grid>
        </FilterForm>

        {list.campaigns.length === 0 ? (
          filters.archived ? (
            <EmptyState
              title="Nothing archived"
              description="Archiving takes a campaign out of this list and leaves everything else alone — its runs, its ledger and any prices it has live. Nothing here is ever deleted."
            />
          ) : filtered ? (
            <NoMatches
              noun="campaigns"
              description="Nothing here matches the status and search you have set. Clearing them shows every campaign in the shop."
              clearHref={linkTo({ q: "", status: "", archived: "" })}
            />
          ) : (
            <EmptyState
              title="No campaigns yet"
              description="A campaign is a rule (“20% off this collection”) plus the set of variants it applies to. Nothing is written to your storefront until you apply it, and you can preview the exact result first."
            />
          )
        ) : (
          <>
            {/* Every header says what it becomes when the table collapses to a list.
                `s-table` chooses between a grid and stacked key-value pairs itself —
                `variant` on App Home only offers `auto` and `list`, so there is no way to
                pin the grid — and at this column's width the two are close enough that the
                same page renders both ways on consecutive reloads.

                That is Polaris' call to make. What was ours is that the collapsed form was
                unreadable: every column defaults to `labeled`, so three campaigns became
                fifteen "Priority 900" rows and the name had no more weight than the
                priority. Designating them makes the stacked form a real list row — the
                name is the row, the status badge sits with it, and Open stays on the same
                line — so whichever way it lands, it looks like a decision. */}
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Campaign</s-table-header>
                <s-table-header listSlot="inline">Status</s-table-header>
                {/* What it does, and what to. The list said everything *about* a campaign
                    — name, status, priority, last run — and nothing about what it is.
                    Sami renders exactly these two columns; NA writes the row as a
                    sentence. Either way the index answers "what is this" without opening
                    anything.
                    
                    `inline` for the rule, because collapsed it belongs on the same line
                    as the name — "Autumn sale · 20% off" is the row. The scope is
                    `labeled`: it is longer, and a scope stacked under its own label reads
                    better than one run on after the rule. */}
                <s-table-header listSlot="inline">Rule</s-table-header>
                <s-table-header listSlot="labeled">Applies to</s-table-header>
                {/* Right-aligned in the grid, because it is a number. */}
                <s-table-header listSlot="labeled" format="numeric">
                  Priority
                </s-table-header>
                <s-table-header listSlot="labeled">Last run</s-table-header>
                <s-table-header listSlot="inline"></s-table-header>
              </s-table-header-row>
              <s-table-body>
                {list.campaigns.map((campaign) => (
                  <s-table-row key={campaign.id}>
                    <s-table-cell>
                      {/* The name is the way in, which is what freed the action column.
                          It used to carry a second "Open" button beside Duplicate, and
                          the last of seven columns in a `table-layout: fixed` table is
                          not wide enough for two — so they wrapped onto two lines and
                          every row in the table was twice as tall as it needed to be.
                          A row's identity opening the row is also the convention the
                          admin sets everywhere else.

                          Tertiary, not `s-link`: `ActionRow`'s vocabulary reserves blue
                          for a word inside a sentence, and names a row-leading title as
                          exactly what tertiary is for. It keeps an anchor's behaviour,
                          so middle-click still opens a tab. */}
                      {/* A link, because it is the row's identity and the way in. As a
                          tertiary button it rendered as plain text, so the only thing in
                          the table that opens a campaign looked like a caption — and a
                          merchant scanning the list had nothing telling them the name was
                          clickable at all. */}
                      <s-link href={`/app/campaigns/${campaign.id}`}>{campaign.name}</s-link>
                      {/* Only in the archive view, where every row has it, and on a
                          campaign that turns up in a search from the active list —
                          which is the case that would otherwise be confusing, because
                          the row looks live and is not in the list. */}
                      {/* A warning on one still live or scheduled (#748), which archiving
                          did not end: a neutral tag read as filed away and done. */}
                      {campaign.archived ? <s-badge tone={archivedTone(campaign.state)}>Archived</s-badge> : null}
                    </s-table-cell>
                    <s-table-cell>
                      <s-badge tone={campaign.lifecycle.tone}>
                        {campaign.lifecycle.label}
                      </s-badge>
                    </s-table-cell>
                    <s-table-cell>{campaign.rule}</s-table-cell>
                    <s-table-cell>{campaign.scope}</s-table-cell>
                    <s-table-cell>{campaign.priority}</s-table-cell>
                    <s-table-cell>
                      {campaign.lastRun ? describeLastRun(campaign.lastRun) : <Blank />}
                    </s-table-cell>
                    <s-table-cell>
                      <ActionRow>
                        {/* Duplicate is not recurrence, which re-arms the same sale (#815). It is how
                            next month's different sale gets built out of last month's
                            sale that worked, and the row is where a merchant is when
                            they recognise the one that worked. */}
                        <fetcher.Form method="post">
                          <input type="hidden" name="intent" value="duplicate" />
                          <input type="hidden" name="campaignId" value={campaign.id} />
                          {/* Bordered, because it makes something. A row's action is
                              quiet when it only reveals — Baselines' History opens a panel
                              and closes it again — and bordered when it changes state, and
                              duplicating creates a campaign. Price drift already bordered
                              its three, so the two tables were following different rules
                              for the same kind of control. */}
                          <s-button
                            type="submit"
                            variant="secondary"
                            icon="duplicate"
                            accessibilityLabel={`Duplicate ${campaign.name}`}
                          >
                            Duplicate
                          </s-button>
                        </fetcher.Form>
                      </ActionRow>
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>

            {list.pages > 1 ? (
              <ActionRow>
                {list.page > 1 ? (
                  <s-button icon="chevron-left" href={linkTo({ page: String(list.page - 1) })}>
                    Previous
                  </s-button>
                ) : null}
                {/* Tabular figures: the page number changes in place, and proportional
                    digits make the sentence around it jump every time it does. */}
                <s-text color="subdued" fontVariantNumeric="tabular-nums">
                  Page {list.page} of {list.pages} · {list.total} campaigns
                </s-text>
                {list.page < list.pages ? (
                  <s-button icon="chevron-right" href={linkTo({ page: String(list.page + 1) })}>
                    Next
                  </s-button>
                ) : null}
              </ActionRow>
            ) : null}
          </>
        )}
      </s-stack>
    </s-section>
  );
}
