import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { redirect, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { ensureShop } from "../services/shop.server";
import { toAdminClient } from "../services/admin-client.server";
import { campaignRuns, runToResume, startRun } from "../services/campaigns/index.server";
import { campaignPagePlan } from "../services/campaigns/plan-summary.server";
import { runResponse } from "../lib/campaigns/run-response";
import { ResultBanner } from "../components/ResultBanner";
import { describeSchedule, formatScheduleInstant, parseSchedule } from "../lib/scheduling/window";
import { occurrenceRows } from "../lib/scheduling/occurrence-view";
import { startConfirmationView } from "../lib/campaigns/start-confirmation";
import { scheduledWindow } from "../lib/scheduling/window-input";
import { zoneShiftOf } from "../lib/scheduling/zone-shift";
import { pageScheduleWarnings, scheduleAction } from "../services/campaigns/schedule-control.server";
import { floorsAction, floorsOf } from "../services/campaigns/floors.server";
import { RunHistoryTable } from "../components/RunHistoryTable";
import { rowsToShow } from "../components/RollbackReportTable";
import { RunResultSection } from "../components/RunResultSection";
import { runEvidence } from "../services/campaigns/run-evidence.server";
import { lifecycleContext } from "../services/campaigns/lifecycle-context.server";
import { variantAction } from "../services/campaigns/variant-action.server";
import { RouteBoundary } from "../components/RouteBoundary";
import { reportError } from "../services/error-report.server";
import { withGuard } from "../lib/errors/guard.server";
import { pressCheck } from "../services/campaigns/blast-radius.server";
import { describeCampaign } from "../lib/campaigns/describe";
import { archiveWarning } from "../lib/campaigns/archive-warning";
import { astOf, breachPolicyOf, DEFINITION, isPractice, ruleOf, segmentNameOf } from "../services/campaigns/model.server";
import { actorFor } from "../lib/audit/actor";
import {
  canTransition,
  describeState,
  needsAttention,
  type CampaignState,
} from "../lib/lifecycle/transitions";
import { transitionHistory } from "../services/campaigns/lifecycle.server";
import { housekeepingAction } from "../services/campaigns/housekeeping.server";
import { mailConfigured, readPreferences } from "../services/notifications.server";
import { approvalFor, approvalSummary, decideApproval, requestApproval, SelfApprovalError } from "../services/approvals.server";
import { PageShell } from "../components/PageShell";
import { CampaignTabs, currentTab, tabsFor } from "../components/campaign/CampaignTabs";
import { useKeepers } from "../components/campaign/useKeepers";
import { IN_FLIGHT, RUN_DONE, useRunPolling } from "../components/campaign/useRunPolling";
import { usePlanPolling } from "../components/campaign/usePlanPolling";
import { CampaignHeader } from "../components/campaign/CampaignHeader";
import { CampaignOverviewTab } from "../components/campaign/CampaignOverviewTab";
import { CampaignPreviewTab } from "../components/campaign/CampaignPreviewTab";
import { CampaignRevertTab } from "../components/campaign/CampaignRevertTab";
import { CampaignLedgerTab } from "../components/campaign/CampaignLedgerTab";
import type { CampaignDetailProps } from "../components/campaign/props";
import { Card } from "../components/Card";

export const loader = withGuard("/app/campaigns/$id", async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);
  const campaignId = String(params.id);

  const [plan, runs, record] = await Promise.all([
    // Stored, not planned, once a current plan is (#812); none while a run writes (#803). The
    // client lets a plan made here say how each market will actually be written.
    campaignPagePlan(shop.id, campaignId, { client: toAdminClient(admin), timeZone: shop.timezone }),
    campaignRuns(shop.id, campaignId),
    prisma.campaign.findFirstOrThrow({
      where: { id: campaignId, shopId: shop.id },
      select: {
        ...DEFINITION, // what it prices (#884)
        schedule: true, // and when, which the definition's select no longer brings (#1141)
        autoEnroll: true,
        enrollPendingAt: true,
        status: true,
        guardrailViolationPolicy: true, guardrails: true, // its own floors and policy, if any (#816)
        ruleRows: true,
        note: true,
        archivedAt: true,
        excludedVariantGids: true,
        segments: { select: { name: true }, take: 1 },
      },
    }),
  ]);

  const { preview } = plan;
  const approval = await approvalFor(shop.id, campaignId);
  const state = record.status as CampaignState;
  const practice = isPractice(record);
  // Edits in Shopify holding this campaign, which Apply would write over (#755).
  const heldEdits =
    state === "HELD"
      ? await prisma.driftEvent.count({ where: { shopId: shop.id, campaignId, resolution: "PENDING" } })
      : 0;
  const lifecycle = describeState(
    state,
    await lifecycleContext(shop.id, campaignId, state, record, shop.timezone, preview),
  );
  const history = await transitionHistory(shop.id, campaignId, 8);

  const schedule = parseSchedule(record.schedule);
  const scheduleText = describeSchedule(schedule, shop.timezone, state);
  const window = state === "SCHEDULED" ? scheduledWindow(schedule, shop.timezone) : null; // #760
  const warnings = await pageScheduleWarnings(shop.id, schedule, state, preview.counts.planned); // and a short window's (#829)
  const zoneShift = zoneShiftOf(schedule, state, shop.timezone, new Date()); // its times read differently now (#799)

  // Show the newest run's ledger inline. The first question after a run is always
  // "what exactly did it do to each variant", and making that a second click loses
  // the people who most need the answer. `?run=` picks another of this campaign's runs;
  // one that is not this campaign's is ignored (#764).
  const { selectedRunId, ledgerRun, ledger, ledgerTotal, result } = await runEvidence(
    shop.id,
    campaignId,
    new URL(request.url).searchParams.get("run"),
  );

  // Only for a campaign that has actually written something and could still be
  // reverted: on a draft it would be a report about nothing. Stored with the plan (#812);
  // until one has been worked out, Revert waits for it rather than skipping the report.
  const revertable = state === "ACTIVE" || state === "PARTIAL" || state === "HELD";
  const wantsRollback = revertable && runs.some((run) => run.kind === "APPLY");
  const rollback = wantsRollback ? plan.rollback : null;

  return {
    // The rows the Revert tab renders, not all 102,132: the export reads every one (#812), and
    // every market row, which the tab only names three of in a sentence (#1171).
    rollback: rollback && { ...rollback, rows: rowsToShow(rollback.rows), marketRows: undefined },
    rollbackPending: wantsRollback && !rollback,
    preview,
    runs,
    ledger,
    ledgerTotal,
    result,
    selectedRunId,
    ledgerRun,
    // What "Revert this variant" has already let go of, so its confirmation can say so.
    excludedVariantGids: record.excludedVariantGids,
    scheduleText,
    occurrences: occurrenceRows(schedule, shop.timezone), // a repeating one's next 60 days (#815)
    window,
    timeZone: shop.timezone,
    zoneShift,
    warnings,
    // The same two sentences the index shows, through the same formatter, so a merchant
    // reading "20% off · In Outerwear" in the list meets those words again here.
    ...describeCampaign({ rule: ruleOf(record), ast: astOf(record), segmentName: segmentNameOf(record) }),
    campaignId,
    note: record.note,
    archived: record.archivedAt !== null,
    // What archiving it would leave running, which Archive says before it files it (#748).
    archiving: archiveWarning(state, record.schedule, shop.timezone, lifecycle.label, practice),
    // Where the run report goes, so the confirmation can say so at the moment a merchant
    // decides whether they have to sit and watch. See #475. Undefined while this deployment
    // cannot send email: the app does not offer email then, and says nothing about it.
    notifyEmail: mailConfigured() ? (await readPreferences(shop.id)).email : undefined,
    autoEnroll: record.autoEnroll,
    enrollPendingAt: record.enrollPendingAt !== null,
    state,
    practice,
    lifecycle,
    approval: approvalSummary(approval),
    needsAttention: needsAttention(state) || (preview.recapturedAtSale ?? 0) > 0, // its baseline at its sale price (#781)
    heldEdits,
    history,
    // What it does when a price would breach a floor, as its plan does (#789): the store's until it starts.
    breachPolicy: await breachPolicyOf(shop.id, record),
    floors: await floorsOf(shop.id, record, shop.timezone), // which floors it is planned with, and whose (#816)
    // Whether the scheduler and Flow may start it as it is now (#1009), from this preview.
    startConfirmation: startConfirmationView(record.schedule, preview.confirm, (at) => formatScheduleInstant(at, shop.timezone)),
  };
});

export const action = withGuard("/app/campaigns/$id", async ({ request, params }: ActionFunctionArgs) => {
  const { admin, session, sessionToken } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);
  const actor = actorFor(sessionToken, session.shop);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const campaignId = String(params.id);

  // Copy it, note it, file it away. None of the three touches a price, so they are
  // answered before any of the machinery that does — see `housekeepingAction`.
  const housekeeping = await housekeepingAction(shop.id, campaignId, actor, form);
  if (housekeeping) {
    return housekeeping.redirectTo ? redirect(housekeeping.redirectTo) : housekeeping;
  }

  // Calling off or moving a campaign that has not started (#760). None of it writes a price.
  const scheduling = await scheduleAction(shop.id, campaignId, intent, form, toAdminClient(admin), actor);
  if (scheduling) return scheduling;
  // Its own floors and policy (#816): below the store's only with the word typed. No price written.
  const floors = await floorsAction(shop.id, campaignId, intent, form, actor);
  if (floors) return floors;
  if (intent === "request-approval") {
    await requestApproval(shop.id, campaignId, actor);
    return { ok: true, message: "Approval requested. Somebody else needs to sign this off." };
  }

  if (intent === "approve" || intent === "decline") {
    try {
      await decideApproval(
        shop.id,
        campaignId,
        actor,
        intent === "approve" ? "approve" : "decline",
        String(form.get("note") ?? "") || undefined,
      );
      return {
        ok: true,
        message: intent === "approve" ? "Approved." : "Declined, and the campaign cannot run.",
      };
    } catch (error) {
      if (error instanceof SelfApprovalError) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
  }
  // Resume continues the run that left the campaign PARTIAL, in its own direction: after
  // a partial revert it finishes the revert, it does not re-apply the sale (#702).
  const reverting =
    intent === "revert" ||
    (intent === "resume" && (await runToResume(String(params.id)))?.kind === "REVERT");

  // A-3.11: over the blast-radius threshold a merchant types the word first, and the
  // check is here rather than only in the modal. See `pressCheck`; an untyped press is
  // checked again on the run's own plan (#812).
  const press = await pressCheck(shop.id, campaignId, intent, String(form.get("confirmation") ?? ""), toAdminClient(admin));
  if (press.refusal) return { ok: false, message: press.refusal, details: [] };

  try {
    // Reverting one variant out of a running campaign, rather than ending the whole
    // thing. The exclusion is durable, so tonight's scheduled run leaves it alone too --
    // which is why the press is checked against the campaign and its ledger first (#764).
    const variant = await variantAction(shop.id, campaignId, intent, form, toAdminClient(admin), actor);
    if (variant) return variant;

    // Resume is an ordinary apply. The resolver is idempotent, so rows already at the
    // campaign price are planned as "already correct" and cost nothing — only the ones
    // that failed last time are written again. A separate retry path would be a second
    // implementation of the same thing, free to disagree with the first.
    // Up to fifty variants here, as always; larger, a queued row the worker writes (D29, #808).
    const result = await startRun(shop.id, String(params.id), toAdminClient(admin), "page", {
      revert: reverting,
      resume: intent === "resume",
      actor,
      // Rows the merchant ticked "leave as it is" in the rollback report. Only
      // meaningful on a revert; an apply has no drifted-row conversation to honour.
      skipVariantGids: reverting ? form.getAll("keep").map(String) : undefined,
      untypedPress: press.untyped && !reverting,
    });

    // Deferred, refused and clean all come back looking alike — see `runResponse`,
    // where two of the three would otherwise read as "Applied 0 variants, all verified".
    return runResponse(result, reverting ? "Reverted" : intent === "resume" ? "Resumed" : "Applied");
  } catch (error) {
    // A failed run is the highest-stakes error in the app: the merchant needs to know
    // their prices are intact, in words, plus a reference that leads us to the stack.
    const reported = await reportError(error, {
      shopId: shop.id,
      shop: session.shop,
      route: "/app/campaigns/$id",
      method: "POST",
      campaignId: String(params.id),
      intent,
    });

    return {
      ok: false,
      message: reported.userMessage,
      details: reported.errorId ? [`Reference ${reported.errorId}`] : [],
      errorId: reported.errorId,
    };
  }
});

export default function CampaignDetail() {
  // The whole payload, not only the fields read here: `detail` spreads it. See #611.
  const data = useLoaderData<typeof loader>();
  // Only what this component reads for itself. Everything else reaches the tab bodies
  // through `detail`, which spreads the payload.
  const {
    rollback,
    practice,
    preview,
    runs,
    ledger,
    // Renamed so it cannot be mistaken for the fetcher's reply to the last action, which
    // the banner shows. Two different "results" on one page is how the wrong one gets
    // rendered.
    result: runResult,
    selectedRunId,
    timeZone,
    lifecycle,
    state,
    needsAttention: attention,
  } = data;
  // Typed from the action itself, not asserted. `ActionData = RunResponse & …` told the
  // compiler every reply carried `details`, and saving a note, asking for approval and
  // deciding it do not -- so the banner mapped undefined and took the page down (#714).
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";

  // Gated on the lifecycle and on guardrails, deliberately not on "would this write
  // anything": a campaign whose prices already match still has to be applied to take
  // ownership of them, or it sits in Draft and nothing ever reverts those prices. Not
  // while a run is writing (#790): the worker's run can take minutes, and a black Apply
  // beside "Applying" asks for a second one. A practice campaign can never be applied —
  // the run path refuses it outright, and the button is not merely disabled: offering a
  // control that exists only to be refused undermines the promise the merchant was given
  // when they chose practice.
  // Nor a stored rule the run refuses (#818): the preview says why.
  // Nor before there is a preview to confirm (#812).
  const unappliable = Boolean(preview.blocked || preview.refused || preview.planning);
  const canApply = !practice && !unappliable && canTransition(state, "APPLYING") && !IN_FLIGHT.has(state);

  const tabs = tabsFor({ runs, rollback, ledger, ledgerTotal: data.ledgerTotal });
  const { keepers, pending: keepersPending } = useKeepers(rollback);
  // A run in the worker, followed to its end (#790): where it has got (#808), and its time left (#820).
  const { eta, phase, done } = useRunPolling(data.campaignId, state);
  usePlanPolling(data.campaignId, preview); // a plan in the worker, followed until it is stored (#812)
  const [params] = useSearchParams();
  const tab = currentTab(tabs, params.get("tab"));

  // One bundle rather than threading twenty props through five components. Spread from
  // the loader payload and **not cast**: the hand-written literal that used to be here
  // had drifted six fields behind the loader, and `as CampaignDetailProps` was what kept
  // the compiler quiet — which is how the apply dialog came to show an empty Rule, an
  // empty Applies to, and "Nobody is emailed" on a shop that had an address. See #611 and
  // `detail-props.test.ts`. `attention` is the components' shorter name for the loader's
  // `needsAttention`; both are declared, so both are passed.
  const detail: CampaignDetailProps = {
    ...data,
    fetcher,
    busy,
    canApply,
    attention,
    keepers,
    keepersPending,
    eta,
    phase,
  };

  return (
    <PageShell heading={preview.name} backTo={{ href: "/app/campaigns", label: "Campaigns" }}>
      <ResultBanner result={done ? RUN_DONE : fetcher.data} />

      {attention ? (
        <s-banner tone={lifecycle.tone === "critical" ? "critical" : "warning"}>
          <s-paragraph>{lifecycle.label}</s-paragraph>
          <s-paragraph>{lifecycle.explanation}</s-paragraph>
          {lifecycle.nextAction?.intent === "drift" ? (
            <s-button href="/app/prices/drift">{lifecycle.nextAction.label}</s-button>
          ) : null}
        </s-banner>
      ) : null}

      {preview.blocked ? (
        <s-banner tone="critical">
          <s-paragraph>{preview.blocked.message}</s-paragraph>
        </s-banner>
      ) : null}
      {/* A stored rule the run refuses, in the run's own words (#818). */}
      {preview.refused ? <s-banner tone="critical"><s-paragraph>{preview.refused}</s-paragraph></s-banner> : null}

      {/* Status and what to do about it, above the tabs and visible in every state.
          PARTIAL and HELD are the product's whole trust proposition; putting them inside
          a tab would be hiding exactly the states that must not be hidden. The practice
          banner opens it, beside the button it names (#1077). */}
      <CampaignHeader {...detail} />

      <CampaignTabs tabs={tabs} current={tab} />

      {tab === "overview" ? <CampaignOverviewTab {...detail} /> : null}
      {tab === "preview" ? <CampaignPreviewTab {...detail} /> : null}
      {tab === "runs" ? (
        <>
        {runResult ? <RunResultSection result={runResult} /> : null}

        {runs.length > 0 ? (
          <Card heading="Run history">        <RunHistoryTable runs={runs} selectedRunId={selectedRunId} timeZone={timeZone} />
          </Card>
        ) : null}

        </>
      ) : null}
      {tab === "revert" ? <CampaignRevertTab {...detail} /> : null}
      {tab === "ledger" ? <CampaignLedgerTab {...detail} /> : null}
    </PageShell>
  );
}

export function ErrorBoundary() {
  return <RouteBoundary />;
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
