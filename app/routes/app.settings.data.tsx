/**
 * Settings → Your data: everything Anchor keeps about the store, as one download (#820, PRD
 * A-5.5 "data export").
 */

import { useState } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { ensureShop } from "../services/shop.server";
import { withGuard } from "../lib/errors/guard.server";
import { downloadFile } from "../lib/reporting/csv";
import { formatCount } from "../lib/format/display";
import { RouteBoundary } from "../components/RouteBoundary";
import { PageSections, PageShell } from "../components/PageShell";
import { Card } from "../components/Card";
import { Secondary } from "../components/Type";
import { SPACE } from "../lib/ui/spacing";

export const loader = withGuard("/app/settings/data", async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);

  const [campaigns, baselines, runs, entries] = await Promise.all([
    prisma.campaign.count({ where: { shopId: shop.id } }),
    prisma.baseline.count({ where: { shopId: shop.id, supersededAt: null } }),
    prisma.campaignRun.count({ where: { shopId: shop.id } }),
    prisma.auditLogEntry.count({ where: { shopId: shop.id } }),
  ]);
  return { domain: shop.domain, campaigns, baselines, runs, entries };
});

export default function YourData() {
  const { domain, campaigns, baselines, runs, entries } = useLoaderData<typeof loader>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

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
