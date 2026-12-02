/**
 * Settings → Your data (#820, PRD A-5.5): everything Anchor keeps about the store as one
 * download, and the danger zone -- ending every running campaign, recapturing every baseline,
 * and deleting Anchor's data for the store. Each destructive action is typed to confirm.
 */

import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import { ensureShop } from "../services/shop.server";
import { withGuard } from "../lib/errors/guard.server";
import { downloadFile } from "../lib/reporting/csv";
import { formatCount } from "../lib/format/display";
import { RouteBoundary } from "../components/RouteBoundary";
import { PageSections, PageShell } from "../components/PageShell";
import { Card } from "../components/Card";
import { Secondary } from "../components/Type";
import { Field } from "../components/FieldGrid";
import { SPACE } from "../lib/ui/spacing";
import { actorFor } from "../lib/audit/actor";
import { showToast } from "../lib/ui/toast";
import { toAdminClient } from "../services/admin-client.server";
import { dangerState, deleteRefusal, deleteStoreData, endEveryCampaign } from "../services/danger-zone.server";

/** What each destructive action asks to have typed. Words, so a slip of the keyboard is not one. */
export const END_ALL_WORD = "end all";

export const loader = withGuard("/app/settings/data", async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);

  const [danger, refusal] = await Promise.all([dangerState(shop.id), deleteRefusal(shop.id)]);
  const { campaigns, baselines, runs, entries } = danger.counts;
  return { domain: shop.domain, campaigns, baselines, runs, entries, danger, refusal };
});

type ActionData = { ok: boolean; message: string };

export const action = withGuard("/app/settings/data", async ({ request }: ActionFunctionArgs): Promise<ActionData> => {
  const { admin, session, sessionToken } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);
  const actor = actorFor(sessionToken, session.shop);
  const form = await request.formData();
  const typed = String(form.get("confirm") ?? "").trim().toLowerCase();

  switch (form.get("intent")) {
    case "end-all": {
      if (typed !== END_ALL_WORD) return { ok: false, message: `Nothing was ended. Type “${END_ALL_WORD}” to confirm.` };
      const { ended, refused } = await endEveryCampaign(shop.id, toAdminClient(admin), actor);
      if (ended.length === 0 && refused.length === 0) return { ok: true, message: "No campaign is running, so nothing was ended." };
      return {
        ok: refused.length === 0,
        message:
          `${ended.length === 1 ? "1 campaign is" : `${ended.length} campaigns are`} being ended in the background, ` +
          "keeping any price somebody edited by hand. Each campaign's page shows how far it has got." +
          (refused.length > 0 ? ` Not ended: ${refused.map((item) => `“${item.name}” (${item.reason})`).join("; ")}.` : ""),
      };
    }
    case "delete-all": {
      if (typed !== shop.domain.toLowerCase()) {
        return { ok: false, message: `Nothing was deleted. Type the store's address, ${shop.domain}, to confirm.` };
      }
      const result = await deleteStoreData(shop.id, toAdminClient(admin), actor);
      if (!result.ok) return { ok: false, message: `Nothing was deleted. ${result.message}` };
      return {
        ok: true,
        message:
          `Deleted ${formatCount(result.removed.campaigns)} campaigns, ${formatCount(result.removed.baselines)} baselines and ` +
          `${formatCount(result.removed.runs)} runs. Your catalogue is syncing again to capture fresh baselines.`,
      };
    }
    default:
      return { ok: false, message: "Nothing was changed. Reload the page and try again." };
  }
});

export default function YourData() {
  const { domain, campaigns, baselines, runs, entries, danger, refusal } = useLoaderData<typeof loader>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const fetcher = useFetcher<ActionData>();
  const pending = fetcher.state !== "idle" ? String(fetcher.formData?.get("intent") ?? "") : null;

  useEffect(() => {
    if (fetcher.data) showToast(fetcher.data.ok ? "Done" : "Nothing was changed", !fetcher.data.ok);
  }, [fetcher.data]);

  const download = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const store = domain.replace(/\.myshopify\.com$/, "");
      setProblem(await downloadFile("/app/export/everything", `anchor-data-${store}-${new Date().toISOString().slice(0, 10)}.zip`));
    } catch {
      setProblem("The download didn't finish. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <PageShell heading="Your data">
      <PageSections>
        <Card
          heading="Export your data"
          lede="Everything Anchor keeps about this store, as one zip: to keep a copy, to audit, or to take with you."
        >
          <s-stack gap={SPACE.section}>
            <s-unordered-list>
              <s-list-item>
                {formatCount(campaigns)} {campaigns === 1 ? "campaign" : "campaigns"} as defined: rules, scope, schedule,
                markets and policies
              </s-list-item>
              <s-list-item>Your segments and settings</s-list-item>
              <s-list-item>
                {formatCount(baselines)} current {baselines === 1 ? "baseline" : "baselines"}, as Prices → Baselines
                exports them
              </s-list-item>
              <s-list-item>
                {formatCount(runs)} {runs === 1 ? "run" : "runs"}, with how each ended and its counts
              </s-list-item>
              <s-list-item>
                The activity log, {formatCount(entries)} {entries === 1 ? "entry" : "entries"}
              </s-list-item>
            </s-unordered-list>

            <s-stack direction="inline" gap={SPACE.item} alignItems="center">
              <s-button type="button" icon="download" onClick={download} loading={busy || undefined}>
                Download all data (.zip)
              </s-button>
              {problem ? <s-text tone="critical">{problem}</s-text> : null}
            </s-stack>

            <Secondary>
              Every price a run wrote is in that run&apos;s ledger, exported from the campaign&apos;s Runs tab: a
              store&apos;s whole history can be more rows than one file holds. The download is recorded in the
              activity log.
            </Secondary>
          </s-stack>
        </Card>

        <Card heading="Danger zone" lede="Changes to the whole store at once. Each one asks you to type a word first.">
          <s-stack gap={SPACE.section}>
            {fetcher.data ? (
              <s-banner tone={fetcher.data.ok ? "success" : "critical"}>
                <s-paragraph>{fetcher.data.message}</s-paragraph>
              </s-banner>
            ) : null}

            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="end-all" />
              <s-stack gap={SPACE.item}>
                <s-text type="strong">End every running campaign</s-text>
                <Secondary>
                  {danger.live.length === 0
                    ? "No campaign is running."
                    : `Reverts ${danger.live.length === 1 ? "the 1 running campaign" : `all ${danger.live.length} running campaigns`} (${danger.live
                        .slice(0, 5)
                        .map((campaign) => `“${campaign.name}”`)
                        .join(", ")}${danger.live.length > 5 ? ", …" : ""}) in the background. A price somebody edited by hand is kept, not written over.`}
                  {danger.writing > 0 ? ` ${danger.writing === 1 ? "1 campaign is" : `${danger.writing} campaigns are`} being applied or ended now; end those from their own page once that finishes.` : ""}
                  {" "}Scheduled campaigns still start at their time.
                </Secondary>
                <Field width="medium">
                  <s-text-field name="confirm" label={`Type “${END_ALL_WORD}” to confirm`} required disabled={danger.live.length === 0 || undefined} />
                </Field>
                <s-button type="submit" tone="critical" disabled={danger.live.length === 0 || undefined} loading={pending === "end-all" || undefined}>
                  End every running campaign
                </s-button>
              </s-stack>
            </fetcher.Form>

            <s-stack gap={SPACE.item}>
              <s-text type="strong">Recapture every baseline</s-text>
              <Secondary>
                Makes today&apos;s storefront prices the baselines every campaign computes from. Do it when your normal prices
                have changed, never while a sale is running.
              </Secondary>
              <s-button href="/app/prices/baselines/recapture">Go to Recapture baselines</s-button>
            </s-stack>

            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="delete-all" />
              <s-stack gap={SPACE.item}>
                <s-text type="strong">Delete Anchor&apos;s data for this store</s-text>
                <Secondary>
                  Deletes {formatCount(campaigns)} {campaigns === 1 ? "campaign" : "campaigns"} with their runs and ledgers,{" "}
                  {formatCount(baselines)} {baselines === 1 ? "baseline" : "baselines"}, your segments and settings, and the
                  activity log. The app stays installed on its plan, and your catalogue syncs again to capture fresh baselines.
                  Download your data above first if you may want it. This can&apos;t be undone.
                </Secondary>
                {refusal ? <s-text tone="caution">{refusal}</s-text> : null}
                <Field width="medium">
                  <s-text-field name="confirm" label={`Type ${domain} to confirm`} required disabled={refusal ? true : undefined} />
                </Field>
                <s-button type="submit" tone="critical" disabled={refusal ? true : undefined} loading={pending === "delete-all" || undefined}>
                  Delete Anchor&apos;s data
                </s-button>
              </s-stack>
            </fetcher.Form>
          </s-stack>
        </Card>
      </PageSections>
    </PageShell>
  );
}

export function ErrorBoundary() {
  return <RouteBoundary />;
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
