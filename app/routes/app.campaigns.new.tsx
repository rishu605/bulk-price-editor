import { editorRuleFrom } from "../lib/campaigns/editor-rule";
import { catalogueNotice } from "../lib/catalogue/state";
import { catalogueState } from "../services/catalogue-state.server";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, redirect, useActionData, useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { actorFor } from "../lib/audit/actor";
import { labelled, priceListLabel } from "../lib/markets/display-name";
import { GUIDED_PRODUCT_LIMIT } from "../lib/onboarding/steps";
import { scopeChosen } from "../lib/onboarding/guided-scope";
import { AppError } from "../lib/errors/app-error";
import { authenticate } from "../shopify.server";
import { ensureShop } from "../services/shop.server";
import { toAdminClient } from "../services/admin-client.server";
import { confirmShopTimezone, windowInStoreZone } from "../services/shop-timezone.server";
import { facets } from "../services/segments.server";
import { createCampaign } from "../services/campaigns/index.server";
import { requestPlanSummary } from "../services/campaigns/plan-summary.server";
import { unsavedCampaign } from "../services/campaigns/model.server";
import { saveStart } from "../services/campaigns/start-confirmation.server";
import type { CampaignInput } from "../services/campaigns/types";
import { StartConfirmationAsk } from "../components/campaign/StartConfirmation";
import { formatScheduleInstant, type Schedule } from "../lib/scheduling/window";
import { practiceWindowProblem, typedWindow, windowInputProblem } from "../lib/scheduling/window-input";
import { recurrenceFromFields } from "../lib/scheduling/recurrence-input";
import { RepeatFields } from "../components/campaign/RepeatFields";
import { leadFor, scopeRows } from "../services/run-estimate.server";
import { presetStartFor } from "../lib/scheduling/calendar";
import { formatClock, formatCount, formatDay, formatWhen } from "../lib/format/display";
import { PriceImportHistory } from "../components/imports/PriceImportHistory";
import { ImportAnswer } from "../components/imports/ImportAnswer";
import { ROWS_PER_VIEW } from "../lib/ui/table-budget";
import { describeAdjustment } from "../lib/markets/describe";
import {
  profileNameFor,
  readRoundingPolicy,
  roundingLabel,
} from "../lib/money/rounding-policy";
import { roundingChoices, sampleLine } from "../lib/money/rounding-example";
import { ActionRow } from "../components/ActionRow";
import { CampaignNameField } from "../components/campaign/CampaignNameField";
import { importErrorCsv } from "../lib/reporting/baseline-errors";
import { RouteBoundary } from "../components/RouteBoundary";
import { withGuard } from "../lib/errors/guard.server";
import { readSettings, shopCurrency, toGuardrails } from "../services/settings.server";
import { floorsToSave, recordLoosening } from "../services/campaigns/floors.server";
import { describeFloors, FLOOR_FIELDS, floorFieldsFrom, floorFieldsOf } from "../lib/campaigns/campaign-floors";
import { CampaignFloorsFields } from "../components/campaign/CampaignFloorsFields";
import { billingFrom } from "../services/billing.server";
import { canUseSurface } from "../lib/billing/plans";
import prisma from "../db.server";
import {
  compareAtFrom,
  compareAtViolationFrom,
  priorityFrom,
  productStatusesFrom,
  readerFor,
  revertBufferFrom,
  ruleFrom,
  ruleInputProblem,
} from "../lib/campaigns/draft-form";
import { scopeFrom } from "../lib/segments/scope-builder";
import { titleMapFor } from "../services/campaigns/candidates.server";
import { ScopeBuilder } from "../components/scope/ScopeBuilder";
import { MatchCount } from "../components/scope/MatchCount";
import { CompareAtViolationField } from "../components/campaign/CompareAtViolationField";
import { PageSections, PageShell } from "../components/PageShell";
import { UnsavedChanges } from "../components/UnsavedChanges";
import { DraftPreview } from "../components/DraftPreview";
import { FROM_FILE, RuleValueField } from "../components/RuleValueField";
import {
  ImportForm,
  ImportReport,
  type ImportProblem,
} from "../components/imports/ImportForm";
import type { PriceImportResult } from "../services/price-import.server";
import { Field, FieldGrid, FullRow } from "../components/FieldGrid";
import { HelpNote } from "../components/HelpNote";
import { firstPreviewParams } from "../lib/campaigns/first-preview";
import { numberSections } from "../lib/ui/sections";
import { SPACE } from "../lib/ui/spacing";
import type { DraftPreview as Preview } from "../services/campaigns/draft-preview.server";
import { Secondary } from "../components/Type";
import { Card } from "../components/Card";

export const loader = withGuard("/app/campaigns/new", async ({ request }: LoaderFunctionArgs) => {
  const { admin, session, sessionToken } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);

  const url = new URL(request.url);
  const initialRule = editorRuleFrom(url.searchParams);
  const segmentId = url.searchParams.get("segment") ?? "";
  const practice = url.searchParams.get("practice") === "1";
  const guided = url.searchParams.get("guided") === "1";

  // A chosen segment replaces the inline filter rather than narrowing it. Combining
  // the two would mean a campaign whose scope no longer matches the segment the
  // merchant thinks it targets, which is exactly the confusion segments exist to end.
  const segment = segmentId
    ? await prisma.segment.findFirst({
        where: { id: segmentId, shopId: shop.id },
        select: { id: true, name: true, kind: true, filterAst: true, frozenVariantGids: true },
      })
    : null;

  const [available, segments, priceLists, settings, currency, shopRecord, priceImports, timeZone] =
    await Promise.all([
    facets(shop.id),
    prisma.segment.findMany({
      where: { shopId: shop.id },
      select: { id: true, name: true, kind: true },
      orderBy: { name: "asc" },
    }),
    // Markets the shop actually has. Offered rather than assumed: a single-market
    // store sees no market section at all, which is most stores.
    // Markets and B2B catalogues alike. B2B is listed rather than hidden: a wholesale
    // price list is a surface a campaign can price, and a merchant who has one is
    // usually the merchant who most needs to know whether this sale reaches it.
    prisma.priceListRecord.findMany({
      where: { shopId: shop.id },
      select: {
        priceListGid: true,
        name: true,
        // The market's own title, which is what a merchant called it in Shopify. The
        // `name` beside it is Shopify's, and for a market's implicit list that is
        // "pricing_by_market.19853246698_1786915628". See `priceListLabel`.
        catalogTitle: true,
        currency: true,
        adjustmentBps: true,
        surfaceKind: true,
      },
      orderBy: [{ surfaceKind: "asc" }, { name: "asc" }],
    }).then((rows) => rows.map(labelled)),
    readSettings(shop.id),
    shopCurrency(shop.id),
    prisma.shop.findUniqueOrThrow({
      where: { id: shop.id },
      select: {
        planTier: true,
        subscriptionStatus: true,
        trialEndsAt: true,
        developerStore: true,
      },
    }),
    // The files this shop has already imported, for the spreadsheet option. One indexed
    // read alongside six others — cheap enough not to be worth loading conditionally,
    // and loading it on demand would mean a table that appears a beat after the option
    // that reveals it.
    prisma.priceImport.findMany({
      where: { shopId: shop.id },
      orderBy: { createdAt: "desc" },
      take: ROWS_PER_VIEW,
      select: {
        id: true,
        name: true,
        currency: true,
        rowsRead: true,
        rowsMatched: true,
        createdBy: true,
        createdAt: true,
      },
    }),
    // The store's zone, asked of Shopify on every visit rather than read off the shop row
    // (#799). The row was UTC until a first sync, and this page said UTC was the zone "from
    // your Shopify store settings". Null when Shopify does not answer, and the When card
    // says so instead of naming a zone Anchor has not read.
    confirmShopTimezone(shop.id, toAdminClient(admin), actorFor(sessionToken, session.shop)),
  ]);

  // The filter builder's scope as the link carries it (#817): its own field, or the fields
  // before it. With the names of any products it picked, which the field carries as ids only.
  const scope = scopeFrom(readerFor(url.searchParams)).draft;
  const pickedTitles = Object.fromEntries(await titleMapFor(shop.id, [...scope.include, ...scope.exclude]));

  const billing = billingFrom(shopRecord);
  // The store's floors, which a campaign's own start from in Advanced (#816).
  const storeGuardrails = toGuardrails(settings, currency);

  // No preview here, deliberately, and this is load-bearing enough to be worth a
  // paragraph.
  //
  // #442 primed the panel from the loader so it arrived populated. `previewDraft` has to
  // load *every* candidate in scope and plan all of them — the counts are exact, so it
  // cannot sample — and only then keeps 25 rows to show. In front of first paint that is
  // a minute of blank page on a 3,669-variant store and worse on a hundred thousand
  // (#468). Blank is the bad part: nothing has rendered, so there is nothing to put a
  // spinner in, and the page is indistinguishable from the app being broken.
  //
  // The client asks for it instead, once, on mount. Same work, off the critical path,
  // with somewhere to say it is working.

  // Every currency this campaign could price in, for the per-currency rounding selects.
  //
  // Sorted, and therefore **not** a source of "the" currency: the first entry is whichever
  // code sorts first across the shop and its price lists. `baseCurrency` below is the one
  // the rule is actually built in, and anything labelling an amount has to use that
  // (#473).
  const currencies = [
    ...new Set([currency, ...priceLists.map((list) => list.currency)].filter(Boolean)),
  ].sort();

  return {
    // Prefilled, so naming a campaign is never the thing standing between a merchant and
    // a rule. Built here rather than in the component: a name containing today's date
    // computed during render is two different strings on the server and in the browser,
    // which is the hydration mismatch `formatAgo` carries a paragraph about avoiding.
    defaultName: `${practice ? "Practice" : "Sale"} · ${formatDay(new Date(), timeZone ?? shop.timezone)}`,
    timeZone,
    // The clock in that zone, so a merchant can check it against the one on their wall
    // rather than trying to remember what "Asia/Calcutta" means for them. Computed here
    // rather than in the browser — see `formatClock`.
    timeZoneNow: timeZone ? formatClock(new Date(), timeZone) : "",
    priceLists,
    currencies,
    // Gated surfaces are listed with an upgrade prompt rather than hidden. Hiding a
    // feature a merchant is paying a competitor for is how you lose them without ever
    // finding out why.
    gates: {
      market: canUseSurface(billing.plan, "market"),
      b2b: canUseSurface(billing.plan, "b2b"),
    },
    planName: billing.plan.name,
    // The currency `ruleFrom` builds the amount in, in both the action and the resource
    // route. Everything that labels or formats an amount reads this, never `currencies[0]`.
    baseCurrency: currency,
    storeRounding: settings.rounding,
    // The fields start at the store's floors, or at what the full preview's link carries back,
    // and the policy at the store's, named (#816). Untouched, the campaign sets none of them.
    floors: {
      store: describeFloors(storeGuardrails),
      policy: settings.violationPolicy,
      fields: floorFieldsFrom(url.searchParams, floorFieldsOf({}, storeGuardrails, currency)),
    },
    // What the untouched form describes, built here where it can be built reliably.
    // See the note on the mount effect: reading the form for the *first* request gets a
    // scope that matches nothing (#470).
    firstPreview: firstPreviewParams(settings.rounding, url.searchParams).toString(),
    // Each option carries a worked example on a real number, in the shop's own currency.
    // Sami and RUBIX both do this and it is the difference between a merchant guessing
    // what "Nearest 10" means and knowing — see `rounding-example.ts`, and #489 for what
    // the examples turned out to reveal about two of the labels.
    roundingOptions: roundingChoices(currency),
    sample: sampleLine(currency),
    facets: available,
    // Whether there is a catalogue to narrow at all (#800). On a store that has never
    // synced, the pickers are empty and the guided button waits for something it cannot get.
    catalogue: catalogueNotice(await catalogueState(shop.id)),
    segments,
    usingSegment: segment ? { id: segment.id, name: segment.name, kind: segment.kind } : null,
    practice,
    guided,
    // Set when the merchant arrived by clicking a day on the calendar.
    presetStart: presetStartFor(url.searchParams.get("startAt")),
    // The rule a link opened the editor with, rendered by the fields themselves (#718,
    // #771): the full preview's "Campaign" back link carries the whole form, and Home's
    // "Or set a scope…" carries the % typed there. The first preview already prices these
    // values, so a form showing the defaults beside it was a preview of a different rule.
    // Four old import URLs arrive with `ruleKind=from-file` and land on the file.
    initialRule,
    initialRuleKind: initialRule.kind,
    // Rounding as the form shows it: the link's, where it carries any, over the store's.
    formRounding: {
      default: initialRule.rounding.default ?? settings.rounding.default,
      byCurrency: Object.fromEntries(
        Object.entries({ ...settings.rounding.byCurrency, ...initialRule.rounding.byCurrency }).filter(
          ([, profile]) => profile && profile !== "inherit",
        ),
      ),
    },
    priceImports: priceImports.map((row) => ({
      ...row,
      // `formatWhen`, not a second call to toLocaleString: the locale is centralised
      // there, and a page that picks its own drifts from every other page's dates.
      createdAt: formatWhen(row.createdAt, timeZone ?? shop.timezone),
    })),
    // Past imports only, so the stored zone will do when Shopify did not answer just now.
    importsTimeZone: timeZone ?? shop.timezone,
    scope,
    pickedTitles,
    selected: {
      segment: segmentId,
      // Ticked when the full preview's "Back to the campaign" carries them, so the boxes
      // say what the preview the merchant just read was pricing (#751).
      includeDraft: (url.searchParams.get("includeDraft") ?? "") !== "",
      includeArchived: (url.searchParams.get("includeArchived") ?? "") !== "",
    },
    // A guided campaign that still covers everything. The banner says "narrow the scope
    // to a handful of products — five is plenty" and the form defaulted to the whole
    // catalogue, so a merchant following the checklist and pressing the obvious button
    // got a whole-catalogue sale having just been told they were doing a small one.
    // See #624 and `GUIDED_PRODUCT_LIMIT`.
    // Only where the page starts. The scope is in the POST form, not the URL, so the
    // component re-reads it on every change (#715).
    guidedNeedsScope: guided && !scopeChosen(readerFor(url.searchParams)),
  };
});

export const action = withGuard("/app/campaigns/new", async ({ request }: ActionFunctionArgs) => {
  const { admin, session, sessionToken } = await authenticate.admin(request);
  const shop = await ensureShop(session.shop);

  const form = await request.formData();

  // The shop's own currency, not a form field. The form never had one, so this used to
  // fall back to "USD" on every store -- and the conversion to minor units used a
  // literal 100, so a JPY amount came out a hundred times too large as well (#343).
  const read = readerFor(form);
  const currency = await shopCurrency(shop.id);
  // Refused here, naming the field (#696). A blank amount read as 0, so an exact price left
  // empty saved a campaign that priced the whole scope at 0.01; a decimal comma crashed;
  // 9.995 dollars was rounded to 9.99 by float error (#1068).
  const ruleProblem = ruleInputProblem(read, currency);
  if (ruleProblem) {
    throw new AppError({ code: "VALIDATION", userMessage: `${ruleProblem} Nothing was created.` });
  }
  const rule = ruleFrom(read, currency);
  const compareAtPolicy = compareAtFrom(read);
  // The scope as the preview reads it, not a copy of that reading (#817): the filter builder's
  // field, or the fields before it. A scope a merchant sets, sees previewed and does not get --
  // or the reverse -- is what rule 4 says preview and execution must never be.
  const scope = scopeFrom(read);

  const dates = {
    startDate: String(form.get("startDate") ?? ""),
    startTime: String(form.get("startTime") ?? ""),
    endDate: String(form.get("endDate") ?? ""),
    endTime: String(form.get("endTime") ?? ""),
  };

  // A practice campaign is previewed and never applied, so it has no window to wait for
  // (#827). The editor does not show the dates in practice mode; this is the same rule for
  // a request that did not come through that page. Before the window's own checks, whose
  // advice for an end with no start -- add a start -- is the wrong advice here.
  const practice = String(form.get("practice") ?? "") === "1";
  const typed = typedWindow(dates);
  const practiceProblem = practice ? practiceWindowProblem({ start: typed.startLocal || null, end: typed.endLocal || null }) : null;
  if (practiceProblem) {
    throw new AppError({ code: "VALIDATION", userMessage: `${practiceProblem} Nothing was created.` });
  }

  // Read in the zone Shopify has for the store now, asked for here and not taken from the
  // shop row: the row was UTC until a first sync, so a 9 AM sale typed before one opened at
  // 4 AM in New York (#799). Refused if Shopify does not say. A typed time the clocks skip
  // or repeat is scheduled by P3.9's rule and said out loud.
  const actor = actorFor(sessionToken, session.shop);
  const typedIn = await windowInStoreZone(shop.id, toAdminClient(admin), actor, dates, "Nothing was created.");
  if (!typedIn.ok) throw new AppError({ code: "VALIDATION", userMessage: typedIn.message });
  const { startUtc, endUtc, clockNotes } = typedIn;
  const zone = typedIn.zone ?? shop.timezone;

  // Refused here, naming the field, rather than created and then warned about on a page
  // that cannot fix it: an end before the start, or one already past, is a campaign that
  // sits in Scheduled forever (#760).
  const windowProblem = windowInputProblem({
    startUtc,
    endUtc,
    now: new Date(),
    describe: (iso) => `${formatScheduleInstant(iso, zone)} (${zone})`,
  });
  if (windowProblem) {
    throw new AppError({ code: "VALIDATION", userMessage: `${windowProblem} Nothing was created.` });
  }

  // Repeats (#815): the window typed is the first sale, and these say which days it comes back.
  const repeating = recurrenceFromFields(
    { repeat: read("repeat"), days: form.getAll("repeatDay").map(String), every: read("repeatEvery"), until: read("repeatUntil") },
    { startUtc, endUtc, zone },
  );
  if (repeating.problem) throw new AppError({ code: "VALIDATION", userMessage: `${repeating.problem} Nothing was created.` });

  // A schedule needs a valid start. Anything else stays manual rather than being
  // half-scheduled, which would leave the merchant unsure whether it will fire.
  const schedule: Schedule | undefined = startUtc
    ? {
        kind: "window",
        startAt: startUtc,
        endAt: endUtc ?? undefined,
        revertBufferMinutes: revertBufferFrom(read),
        ...(clockNotes.length > 0 ? { clockNotes } : {}),
        // The zone the times were typed in, so a later change of zone can say what moved.
        zone,
        ...(repeating.recurrence ? { recurrence: repeating.recurrence } : {}),
      }
    : undefined;

  // Every checked market. `getAll` rather than `get`, because a campaign priced into
  // three markets sends the field three times and `get` would keep only the first.
  const priceLists = form
    .getAll("priceList")
    .map((value) => String(value))
    .filter(Boolean);

  const segmentId = String(form.get("segment") ?? "").trim();
  // Refused by name, as the rule is. Not over a segment, which replaces the builder's scope.
  if (!scope.ok && !segmentId) {
    throw new AppError({ code: "VALIDATION", userMessage: `${scope.problem} Nothing was created.` });
  }

  // The page holds its button until a guided campaign is narrowed; this is the same rule
  // for a submit that did not come through that button -- no JavaScript, or a hand-built
  // request. See `scopeChosen`.
  if (String(form.get("guided") ?? "") === "1" && !scopeChosen(readerFor(form))) {
    throw new AppError({
      code: "VALIDATION",
      userMessage:
        "Your first campaign still covers the whole catalogue. Pick a collection, a vendor, a tag or a title — or a saved segment — so the first run is a handful of products you can check, then create it again.",
    });
  }

  // A campaign on a store Anchor has not read prices nothing, and its times would be
  // read in a zone the first sync has not recorded yet (#799). Refused with where to go
  // (#800).
  const catalogue = catalogueNotice(await catalogueState(shop.id));
  if (catalogue) {
    throw new AppError({
      code: "VALIDATION",
      userMessage: `${catalogue.title}, so this campaign would price nothing. ${catalogue.description} Nothing was created.`,
    });
  }

  const input: CampaignInput = {
    name: String(form.get("name") ?? "Untitled campaign").trim() || "Untitled campaign",
    ast: scope.ok ? scope.ast : { groups: [] },
    ...(segmentId ? { segmentId } : {}),
    // The reader the live preview uses, so a box ticked there is a box this keeps (#751).
    productStatuses: productStatusesFrom(read),
    ...(practice ? { practice: true } : {}),
    rule,
    compareAtPolicy,
    // What a compare-at not above the new price does (#817, PRD A-3.3): "clear" unless chosen.
    compareAtViolationPolicy: compareAtViolationFrom(read),
    rounding: readRoundingPolicy(form.entries()),
    priority: priorityFrom(read),
    // An unchecked checkbox is simply absent from the form, so presence is the value.
    autoEnroll: form.get("autoEnroll") !== null,
    tagKit: String(form.get("tagKit") ?? "")
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean),
    priceLists,
    schedule,
  };

  // Its own floors and policy (#816). Below the store's only with the word typed, asked as data
  // as the start's confirmation is, so the form keeps everything typed into it. Before the start's
  // check, which plans the campaign with them.
  const floors = await floorsToSave(shop.id, read, {}, actor, "Nothing was created.");
  if (!floors.ok) return { loosen: floors.ask };
  input.guardrails = floors.guardrails;

  // A dated campaign is started by the scheduler, which cannot ask for the typed
  // confirmation, so the save asks for it instead (#1009): the start's own check, over the
  // campaign as it is about to be stored. Answered as data rather than thrown, so the form
  // keeps everything typed into it and shows the box beside the button.
  if (schedule) {
    const start = await saveStart(shop.id, await unsavedCampaign(shop.id, input), String(form.get("confirmation") ?? ""), actor);
    // With the floors' question too, where the word was typed for it, so its box keeps it (#816).
    if (!start.ok) return { confirm: { unconfirmed: start.unconfirmed, radius: start.radius }, loosen: floors.ask };
    if (start.confirmation) input.startConfirmed = start.confirmation;
  }

  const campaign = await createCampaign(shop.id, input, { actor });
  // Start early (#829, opt-in): how far ahead to begin applying, from this store's run rate and
  // the scope as it is now. Kept as the choice when there is no rate yet, and said on its page.
  if (schedule && read("startEarly") === "on") {
    const lead = await leadFor(shop.id, await scopeRows(shop.id, campaign));
    await prisma.campaign.update({
      where: { id: campaign.id },
      data: { schedule: { ...(campaign.schedule as object), startEarly: true, ...(lead ? { applyLeadMinutes: lead } : {}) } as never },
    });
  }
  // Who typed the word for floors below the store's, and what they went below (#816).
  await recordLoosening(shop.id, campaign.id, actor, floors);
  // Planned in the background as it is created when its scope is too large to plan as its
  // page loads, so the page it lands on finds a plan ready or on its way (#812).
  await requestPlanSummary(shop.id, campaign.id);

  return redirect(`/app/campaigns/${campaign.id}`);
});

export default function NewCampaign() {
  const {
    facets: available,
    catalogue,
    scope,
    pickedTitles,
    selected,
    segments,
    usingSegment,
    practice,
    guided,
    guidedNeedsScope,
    timeZone,
    timeZoneNow,
    importsTimeZone,
    initialRuleKind,
    initialRule,
    formRounding,
    priceImports,
    priceLists,
    currencies,
    storeRounding,
    roundingOptions,
    sample,
    presetStart,
    gates,
    planName,
    defaultName,
    firstPreview,
    baseCurrency,
    floors,
  } = useLoaderData<typeof loader>();

  // A dated save the start check asked about (#1009): the box that asks sits by the button.
  const answer = useActionData<typeof action>();

  // The live price preview. Debounced, because it plans the whole scope on every call
  // and a merchant typing "-20" would otherwise ask three times on the way there.
  const previewFetcher = useFetcher<Preview>();
  const formRef = useRef<HTMLFormElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const askedForPreview = useRef(false);

  /**
   * Where "see all rows" points, kept in step with the panel it sits under.
   *
   * Rebuilt whenever a preview comes back rather than on every keystroke: the panel is
   * already debounced, and a link that changed faster than the numbers beside it would
   * send a merchant to a different campaign than the one they were reading about.
   */
  const [fullPreviewHref, setFullPreviewHref] = useState<string | undefined>(undefined);

  /**
   * Which way prices change, held here because two sections depend on the answer.
   *
   * A file carries every price it sets, so there is no scope to choose and no amount to
   * enter — and leaving those on screen inert would be worse than a second page, which is
   * what this replaced. #445.
   */
  const [ruleKind, setRuleKind] = useState<string>(initialRuleKind);
  const fromFile = ruleKind === FROM_FILE;
  // The compare-at choice, held for the question beside it (#817): only a compare-at that is
  // set can fail to be above the price.
  const [compareAt, setCompareAt] = useState<string>(initialRule.compareAt);

  // Its own fetcher, posting to the import route. Sharing the editor's would mean one
  // `state` for two very different submissions, so a dry run in flight would put the
  // create button into a loading state it never leaves.
  const importFetcher = useFetcher<{ result?: PriceImportResult; checkKey?: string; ok?: boolean; message?: string }>();
  const importResult = importFetcher.data?.result;
  const importProblems = problemsFrom(importResult);

  /**
   * Whether the guided gate is satisfied, from the form as it stands now (#715).
   *
   * Starts from the loader's reading of the URL and follows the form from then on: the
   * scope fields post with everything else and never reach the URL, so the loader's
   * answer alone never changed and the create button never enabled.
   */
  const [scoped, setScoped] = useState(!guidedNeedsScope);
  // A campaign from a file has no scope to narrow -- the file names its variants.
  const needsScope = guided && !scoped && !fromFile;

  const submitPreview = useCallback(() => {
    const form = formRef.current;
    if (!form) return;

    const fields = new FormData(form);
    previewFetcher.submit(fields, {
      method: "post",
      action: "/app/preview-draft",
    });

    // The same fields, as a link. Built from the same FormData the preview was asked
    // with, so the full list is by construction the campaign the panel is describing —
    // reading the form a second time could catch a keystroke in between.
    setFullPreviewHref(`/app/campaigns/preview?${queryFrom(fields)}`);
  }, [previewFetcher]);

  const requestPreview = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(submitPreview, 400);
  }, [submitPreview]);

  // Every change reprices, and on a guided page also re-reads the scope. The scope read is
  // not debounced: it costs nothing, and a button that lags the field beside it looks
  // broken.
  const formChanged = useCallback(() => {
    requestPreview();
    if (guided && formRef.current) setScoped(scopeChosen(readerFor(new FormData(formRef.current))));
  }, [guided, requestPreview]);

  /*
   * Listened for natively, not with React's `<Form onChange>` (#863).
   *
   * Every field here is a Polaris web component, and their events reach the form as native
   * `input` and `change` events whose target is the custom element. React does not turn
   * those into an `onChange` on an ancestor, so the handler never ran: measured in the
   * admin, one edit gave native change=1, input=2 and React onChange=0. The preview was
   * priced once, at load, and never again, and the guided create button never enabled
   * (#715). `SettingsSaveBar` listens the same way for the same reason.
   *
   * Bound once, through a ref to the latest handler, because `formChanged` changes identity
   * whenever the preview fetcher changes state.
   */
  const latestFormChanged = useRef(formChanged);
  useEffect(() => {
    latestFormChanged.current = formChanged;
  }, [formChanged]);
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    const changed = () => latestFormChanged.current();
    form.addEventListener("input", changed);
    form.addEventListener("change", changed);
    return () => {
      form.removeEventListener("input", changed);
      form.removeEventListener("change", changed);
    };
  }, []);

  // Clear the pending call on unmount, so navigating away mid-type does not fire a
  // request against a page that is gone.
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  // Once, on mount, undebounced, from a payload the loader built rather than from the
  // form.
  //
  // The loader used to price this itself, which put a minute of blank page in front of
  // first paint (#468). Asking from here is the same work with the page already drawn
  // around it — but reading `new FormData(form)` at mount describes something other than
  // what is on screen: an empty filter came back matching nothing (#470). The fields are
  // custom elements, and this is not a thing to bet a preview on. Every later request
  // reads the form, by which point it is trustworthy.
  //
  // A ref rather than an empty dependency array, so the dependencies can be honest. The
  // fetcher changes identity as it moves through its states, so listing it and firing
  // every time would loop; an empty array would mean lying about that in a comment. This
  // says what is meant — ask once — and survives StrictMode's double mount into the
  // bargain.
  useEffect(() => {
    if (askedForPreview.current) return;
    askedForPreview.current = true;

    previewFetcher.submit(new URLSearchParams(firstPreview), {
      method: "post",
      action: "/app/preview-draft",
    });
    setFullPreviewHref(`/app/campaigns/preview?${firstPreview}`);
  }, [firstPreview, previewFetcher]);


  // Numbered from what is actually rendered. Both sections apply today; #445 makes the
  // scope conditional, because a campaign priced from a file has no scope to choose, and
  // a form that jumps from "1 · Rule" to "3 · Schedule" reads as a step gone missing.
  /* Five sections in the order the questions are asked, and the numbering skips what
     this shop cannot answer.

     There were two, and they described what they held badly: "1 · Rule" was the name, the
     rule, compare-at, rounding, the markets checkboxes, a rounding select per currency,
     the schedule and four advanced controls, and "2 · Scope" was the ninth subject. The
     two things a merchant has to decide were the first and the last of them.

     `docs/competitors/na-bulk-price-editor.md` records the shape that works and it is
     this one: a few numbered sections on one page, an "Advanced (optional)" bucket last,
     one submit under all of it. */
  const headings = numberSections([
    { key: "rule", title: fromFile ? "The file" : "How prices change" },
    { key: "scope", title: "Which products", when: !fromFile },
    // Not for practice: a campaign that never applies has nothing for a date to start (#827).
    { key: "when", title: "When", when: !fromFile && !practice },
    { key: "markets", title: "Markets and catalogues", when: !fromFile && priceLists.length > 0 },
    { key: "advanced", title: "Advanced (optional)", when: !fromFile },
  ]);

  return (
    <PageShell
      heading={practice ? "Practice campaign" : guided ? "Your first campaign" : "New campaign"}
      backTo={{ href: "/app/campaigns", label: "Campaigns" }}
      asideWidth="wide"
    >
      {/* Before anything else on the page, because it is the answer to a click that has
          already happened. Nothing here is persisted until the campaign is created, so
          any navigation away is a discard. */}
      <UnsavedChanges form={formRef} describe="this campaign" />
      {practice ? (
        <s-banner tone="info">
          <s-paragraph>
            Practice mode. You will see exactly which prices would change and by how
            much, and nothing will be written to your storefront — not now, and not
            later. This campaign cannot be applied at all.
          </s-paragraph>
        </s-banner>
      ) : null}

      {guided ? (
        <s-banner tone="info">
          <s-paragraph>
            Start small. Set your rule, then narrow the scope to a handful of
            products — {GUIDED_PRODUCT_LIMIT} is plenty — so your first run is quick and
            easy to check. The panel beside it shows every price that would change,
            before anything is applied.
          </s-paragraph>
          {/* The promise, kept. Saying "start small" and defaulting to everything left
              the merchant one obvious button away from a whole-catalogue sale. */}
          {catalogue ? (
            // Nothing to pick from yet, so say why the button waits (#800).
            <s-paragraph>
              <s-text type="strong">{catalogue.title}.</s-text> {catalogue.description}{" "}
              <s-link href={catalogue.action.href}>{catalogue.action.label}</s-link>
            </s-paragraph>
          ) : needsScope ? (
            <s-paragraph>
              <s-text type="strong">
                Pick a collection, a vendor, a tag or a title to narrow this down — the
                button below waits until you have.
              </s-text>
            </s-paragraph>
          ) : null}
        </s-banner>
      ) : null}

      {/* One form, not two.

          The scope used to be its own GET form with an "Update match count" submit, so
          reading the count meant a navigation — which reset every uncontrolled field in
          the rule form below it. Two forms also meant the scope had to be mirrored into
          the create form as six hidden inputs, and a field added to one and forgotten in
          the other would silently stop scoping the campaign.

          One form removes both. It is also what makes the preview live: the fetcher
          already posts `new FormData(form)`, so with the scope inside that form a change
          to a filter reprices exactly as a change to the rule does. */}
      <Form method="post" ref={formRef}>
        <input type="hidden" name="practice" value={practice ? "1" : ""} />
        <input type="hidden" name="guided" value={guided ? "1" : ""} />

        {/* `s-page` spaces its direct children, and these are no longer direct children
            — they are inside a form. `PageSections` is the page rhythm, available for
            exactly this case. Without it two cards touch and read as one card with a
            line through it. */}
        <PageSections>
      <Card heading={headings.rule}>      <s-stack gap={SPACE.section}>
            {/* The rule, and nothing else, first.

                This block was one flat stack of about fifteen full-width controls -- name,
                rule, compare-at, rounding, priority, tags, auto-enrol, a checkbox per
                market, a select per currency, four schedule fields and a revert buffer.
                `FieldGrid` exists for exactly that failure and its doc comment names it:
                a select holding one word rendered twelve hundred pixels wide is "the
                single most unstyled-looking thing in this app". Step 1 above already used
                it; the longer form, the one a merchant actually fills in, did not. */}
            <FieldGrid>
              {/* The one field that keeps the whole row. It names the thing being made,
                  and a title above the settings that describe it is the shape every form
                  of this kind takes. */}
              {/* Not on the file path (#989): the file's form posts on its own and carries
                  its own name field, so this one was a required field the import ignored. */}
              {fromFile ? null : (
                <FullRow>
                  <CampaignNameField defaultName={defaultName} />
                </FullRow>
              )}

              {/* Not wrapped in a `FullRow`, deliberately. This renders *two* fields — the
                  adjustment and its amount — as a fragment, so as bare grid children they
                  land side by side, which is the pair a merchant reads as one decision.
                  Inside a `FullRow` they would both go in one cell and stack. */}
              <RuleValueField
                currency={baseCurrency}
                kind={ruleKind}
                onKindChange={setRuleKind}
                // Only for the kind the link named: switching kind starts that kind afresh.
                initial={ruleKind === initialRule.kind ? initialRule : undefined}
              />

              {/* Everything below is about arithmetic on a baseline, and a file has
                  none — it names a price per variant. Rendered inert they would be four
                  controls a merchant sets and the import ignores, which is exactly the
                  confusion having two pages caused. */}
              {fromFile ? null : (
                <>
              {/* The parenthetical moved into `details`.

                  "Set to baseline (shows a strike-through)" is forty characters, and a
                  select in this column shows about twenty-eight before it clips — so the
                  merchant read "Set to baseline (shows a strik…", which is the label plus
                  a promise that gets cut off half way through. What the option *is* is
                  three words; what it *does* is a note, and a note has a place. */}
              <s-select
                name="compareAt"
                label="Compare-at price"
                details="Setting it to the baseline is what shows a customer the old price struck through."
                onChange={(event) => setCompareAt(String(event.currentTarget.value))}
              >
                <s-option value="set-to-baseline" defaultSelected={initialRule.compareAt === "set-to-baseline"}>
                  Set to baseline
                </s-option>
                <s-option value="leave" defaultSelected={initialRule.compareAt === "leave"}>
                  Leave unchanged
                </s-option>
                <s-option value="clear" defaultSelected={initialRule.compareAt === "clear"}>
                  Clear it
                </s-option>
              </s-select>

              {/* Beside the compare-at, while it sets one (#817, PRD A-3.3). */}
              {compareAt === "set-to-baseline" ? <CompareAtViolationField initial={initialRule.compareAtViolation} /> : null}

              {/* The whole row, because these six options are the longest text in the
                  form: `label · example` puts "Leave prices exactly as calculated ·
                  $2,347.62 → $2,347.62" in a control that gets half a column otherwise,
                  and a rounding rule a merchant cannot read is a rounding rule they will
                  not check.

                  The examples stay in the options rather than moving to a line under the
                  select. A single line describes whichever is already chosen; the point
                  of putting them in the options is that all six explain themselves while
                  the merchant is still comparing them. */}
              <FullRow>
              <s-select
                name="rounding.default"
                label="Rounding"
                details={`Starts from your store setting. Change it here to round this campaign differently. ${sample}`}
              >
                {roundingOptions.map((option) => (
                  <s-option
                    key={option.value}
                    value={option.value}
                    defaultSelected={option.value === formRounding.default}
                  >
                    {/* The example is in the option and not under the select, so all six
                        explain themselves while the merchant is comparing them. A single
                        line describing whichever is currently chosen answers the question
                        after the decision has been made. */}
                    {`${option.label} · ${option.example}`}
                  </s-option>
                ))}
              </s-select>
              </FullRow>
                </>
              )}
            </FieldGrid>

            {/* What "from the baseline" means, next to the field that says it.
                
                The words are the help centre's — "the price a product would be if no
                campaign were running" — because a merchant who reads one definition here
                and a different one in Help has been given two concepts. The second
                sentence is the consequence, which is the part that sells it: every
                competitor computes from the live price, which is why RUBIX's own FAQ has
                to explain that running two sales leaves a product wrong for ever. */}
            {fromFile ? (
              <Secondary>
                A spreadsheet sets each price directly, so there is no baseline
                arithmetic and no scope to choose — the file names the variants. It
                still becomes a campaign, which is what gives it a preview, your
                guardrails and a one-click revert.
              </Secondary>
            ) : (
              <Secondary>
                Changes are computed from each variant&rsquo;s{" "}
                <s-text type="strong">baseline</s-text> — the price it would be if no
                campaign were running — never from what the storefront shows today. So
                running this campaign twice gives the same result as running it once.
              </Secondary>
            )}

            {/* What this rule does to prices, from the same resolver the run uses --
                not an estimate of it. Sits with the rule rather than at the bottom of
                the page, because it exists to answer "did I mean -20% or x0.20?" while
                the merchant is still deciding. With the rarely-touched settings moved to
                the end, it now lands directly under the rule it is previewing. */}

          </s-stack>
      </Card>

      {/* Not rendered at all, rather than rendered and ignored. A file names its own
          variants — a frozen list of exactly the rows it matched — so a scope here would
          be a control a merchant fills in and the import discards, which is the confusion
          the second page caused in the first place. */}
      {fromFile ? null : (
      <Card heading={headings.scope}>    <s-paragraph>
          Which variants the rule above applies to: a saved segment, or the conditions and
          products below. With neither, it covers every active product.
        </s-paragraph>

        <FieldGrid>
          <FullRow>
            <s-select name="segment" label="Saved segment">
              <s-option value="" defaultSelected={!selected.segment}>
                Build a filter below instead
              </s-option>
              {segments.map((segment) => (
                <s-option
                  key={segment.id}
                  value={segment.id}
                  defaultSelected={selected.segment === segment.id}
                >
                  {segment.name} ({segment.kind === "DYNAMIC" ? "dynamic" : "frozen"})
                </s-option>
              ))}
            </s-select>
          </FullRow>

          {usingSegment ? (
            <FullRow>
              <s-banner tone="info">
                <s-paragraph>
                  Targeting the segment <s-text>{usingSegment.name}</s-text>. The filter
                  below is ignored, apart from the draft and archived boxes at the end.{" "}
                  {usingSegment.kind === "DYNAMIC"
                    ? "It re-checks its filter on every run, so products added later join this campaign."
                    : "Its product list is pinned, so this campaign hits exactly those products and nothing added later."}
                </s-paragraph>
              </s-banner>
            </FullRow>
          ) : null}

          {/* The filter builder (#817, PRD A-2.1 and A-2.3), the one the Segments form uses: every
              condition that ships, several values, "or" groups, the product picker, and the
              count under it. It replaced five selects of one value each, ANDed, which could not
              say "Boots or Gloves", "stock of 50 or more" or "these four products".

              The count is the preview's: it prices this same scope through `astToWhere`, so the
              number under the conditions is the one the panel and the run work from. */}
          <FullRow>
            <ScopeBuilder
              facets={available}
              initial={scope}
              pickedTitles={pickedTitles}
              count={
                <MatchCount
                  matched={
                    previewFetcher.data && !previewFetcher.data.ruleProblem && !previewFetcher.data.floorsProblem
                      ? previewFetcher.data.matched
                      : null
                  }
                  pending={previewFetcher.state !== "idle"}
                  problem={previewFetcher.data?.scopeProblem}
                />
              }
            />
          </FullRow>

          {/* Product status, after every condition because it narrows all of them -- and a
              saved segment too, which is why it is not hidden when one is chosen (#751).

              Unticked by default: a campaign covers what the storefront sells. A sale that
              reached drafts held itself the moment the merchant set a draft's price in
              Shopify, and one that reached the archive brought products back already
              discounted and badged. Two boxes rather than one, because they are different
              decisions: pricing a launch that is still a draft is a reason to tick one;
              there is rarely a reason to tick the other. */}
          <FullRow>
            <s-stack gap={SPACE.tight}>
              <s-checkbox
                name="includeDraft"
                value="1"
                label="Include draft products"
                checked={selected.includeDraft || undefined}
                details="Drafts are products you are still preparing. Left out unless ticked, so one you publish during the sale does not go live at a price nobody chose for it."
              />
              <s-checkbox
                name="includeArchived"
                value="1"
                label="Include archived products"
                checked={selected.includeArchived || undefined}
                details="Archived products are not for sale. Left out unless ticked, so one you bring back during the sale does not return already discounted and tagged."
              />
            </s-stack>
          </FullRow>
        </FieldGrid>
      </Card>
      )}

      {/* Its own card, not a heading inside the rule's.

          The editor had two numbered sections and eight subjects. "1 · Rule" held the
          name, the rule, compare-at, rounding, the markets checkboxes, a rounding select
          per currency, the schedule and four advanced controls; "2 · Scope" held the
          other one — and the submit was inside section 1, above the heading of section 2.
          A merchant who filled in the rule and pressed the obvious button never read the
          section that says which products it applies to.

          Left out in practice mode (#827). Its dates made a practice campaign Scheduled,
          promised prices that would "change automatically when the window opens", and had
          the scheduler claim it and be refused every thirty seconds from its start. */}
      {fromFile || practice ? null : (
      <Card heading={headings.when}>    {/* The card's own heading says "When". A second one saying "Schedule (optional)"
            inside it was the heading this block needed while it lived in the middle of
            the rule's card, and it is a heading inside a heading now. The optionality is
            in the sentence below, where it belongs — a merchant who reads "leave the
            start blank" knows what leaving it blank does, which "(optional)" does
            not. */}
        <s-paragraph>
        {/* Only a zone this page has just read from Shopify (#799). It used to print the
            shop row's, which was UTC on any store that had not synced yet -- under the
            words "from your Shopify store settings". */}
        {timeZone ? (
          <s-text>
            Times are in your store&rsquo;s zone, {timeZone}, where it is currently{" "}
            {timeZoneNow}. That comes from your Shopify store settings, so it matches
            your orders. Leave the start blank to run the campaign only when you apply
            it by hand.
          </s-text>
        ) : (
          <s-text>
            Anchor couldn&rsquo;t read your store&rsquo;s time zone from Shopify just now, so it
            can&rsquo;t tell when a time typed here would be, and the dates are off until it
            can. Reload the page to ask again, or leave them empty and apply the campaign by
            hand.
          </s-text>
        )}
      </s-paragraph>

      {/* Date and time as two fields, because Polaris has no datetime component:
          `s-date-field` is date-only. Two Polaris fields beat one native
          datetime-local that would style itself differently from everything
          around it, and the two are recombined server-side.

          The grid rather than an inline stack, so the two pairs line up with each
          other: a stack sizes each child to its content, so End sat a few pixels
          left of Start and the four fields read as four rather than as two pairs. */}
      <FieldGrid>
        <s-date-field name="startDate" label="Start" value={presetStart.slice(0, 10)} disabled={!timeZone || undefined} />
        <s-text-field
          name="startTime"
          label="Start time"
          placeholder="09:00"
          value={presetStart.slice(11)}
          details="24-hour, in your store's zone."
          disabled={!timeZone || undefined}
        />
        <s-date-field name="endDate" label="End (optional)" disabled={!timeZone || undefined} />
        <s-text-field
          name="endTime"
          label="End time"
          placeholder="23:59"
          details="Defaults to the end of that day."
          disabled={!timeZone || undefined}
        />
      </FieldGrid>
      <RepeatFields disabled={!timeZone} />
      <s-checkbox
        name="startEarly"
        label="Start early, so prices are live at the start time"
        details="A large campaign's prices go live when its apply finishes. This begins applying ahead of the start by how long this store's runs take, so some products show the sale price a few minutes early."
        disabled={!timeZone || undefined}
      />
      </Card>
      )}

      {!fromFile && priceLists.length > 0 ? (
      <Card heading={headings.markets}>      <s-paragraph>
            <s-text>
              Your base price always changes. Tick a market to run this campaign
              there too &mdash; each is priced from{" "}
              <s-text>its own normal price in its own currency</s-text>, not
              converted from the base sale price.
            </s-text>
          </s-paragraph>

          {priceLists.map((list) => {
            const gate = list.surfaceKind === "B2B" ? gates.b2b : gates.market;

            return (
              <s-checkbox
                key={list.priceListGid}
                name="priceList"
                value={list.priceListGid}
                disabled={!gate.allowed || undefined}
                label={`${priceListLabel(list)} (${list.currency})${
                  list.surfaceKind === "B2B" ? " · wholesale" : ""
                }`}
                details={
                  !gate.allowed
                    ? gate.message
                    : list.adjustmentBps === null
                      ? "Prices set per product here."
                      : `Normally ${describeAdjustment(list.adjustmentBps)} the base price.`
                }
              />
            );
          })}

          {!gates.market.allowed || !gates.b2b.allowed ? (
            <s-banner tone="info">
              <s-paragraph>
                Some of these need a different plan than {planName}. Everything
                already running keeps running, and reverts always work whatever
                plan you are on.
              </s-paragraph>
              <ActionRow>
                <s-button href="/app/settings/plan">See the plans</s-button>
              </ActionRow>
            </s-banner>
          ) : null}

          <s-paragraph>
            <s-text>
              A price ending that looks considered in one currency can look like a
              mistake in another, and some currencies have no cents to end in.
            </s-text>
          </s-paragraph>

          {/* One select per currency, in columns. A store selling in six currencies
              rendered six full-width bars each holding the phrase "Ends in .99". */}
          <FieldGrid>
            {currencies.map((code) => (
              <s-select key={code} name={`rounding.${code}`} label={`Rounding for ${code}`}>
                <s-option
                  value="inherit"
                  defaultSelected={!formRounding.byCurrency[code]}
                >
                  Same as this campaign&rsquo;s rounding (
                  {roundingLabel(profileNameFor(storeRounding, code), code).toLowerCase()})
                </s-option>
                {roundingOptions.map((option) => (
                  <s-option
                    key={option.value}
                    value={option.value}
                    defaultSelected={formRounding.byCurrency[code] === option.value}
                  >
                    {option.label}
                  </s-option>
                ))}
              </s-select>
            ))}
          </FieldGrid>
      </Card>
      ) : null}

      {fromFile ? null : (
      <Card heading={headings.advanced}>  {/* The pressure valve.

          Four controls a first campaign never touches, all with defaults that are
          right for almost everybody: priority only matters once two campaigns
          overlap, tags only matter if the theme reads them, auto-enrol is on, and
          the revert buffer is meaningless without an end date. They were sitting
          between the rule and the schedule, so the merchant read four settings they
          had no opinion about before reaching the one thing they came to set.

          Named "optional" rather than hidden: Polaris has no disclosure element —
          all 57 tags checked, there is no `s-details` and no accordion — so a
          collapsible here would be hand-rolled chrome in an app that has none. A
          heading that says a block can be skipped does the same job honestly, and
          it is the card's own heading now rather than a second one inside it. */}
      <Secondary>
        Every one of these has a default that suits most campaigns. Skip them
        unless you have a reason.
      </Secondary>

      <FieldGrid>
        <s-number-field
          name="priority"
          label="Priority"
          value="100"
          details="Higher wins when two campaigns cover the same variant. They never stack."
        />

        <s-number-field
          name="revertBuffer"
          label="Revert this many minutes early"
          value="5"
          details="A busy bulk queue takes time; starting early means prices are back before the window closes."
        />

        <FullRow>
          <s-text-field
            name="tagKit"
            label="Storefront tags (optional)"
            placeholder="SALE, SUMMER"
            details="Comma separated. Added to each product while the campaign runs and removed when it ends, so your theme can badge sale items. Tags a product already has are never removed."
          />
        </FullRow>

        <FullRow>
          <s-checkbox
            name="autoEnroll"
            label="Price products that join this campaign while it runs"
            checked
            details="A product you add to the sale later is priced from its own normal price, not the sale price."
          />
        </FullRow>
      </FieldGrid>

      {/* Its own floors and policy (#816), starting at the store's: left alone, it sets none and
          follows the store as every campaign does. Lower than the store's asks for the word. */}
      <CampaignFloorsFields
        currency={baseCurrency}
        initial={floors.fields}
        storeFloors={floors.store}
        storePolicy={floors.policy}
        ask={answer && "loosen" in answer ? answer.loosen : null}
      />
      </Card>
      )}

      {/* Last, and outside every card.

          It was inside "1 · Rule", above the heading of "2 · Scope" — so the obvious
          button was reachable before the merchant had read the section that decides
          which products the rule applies to. A form's submit belongs after the last
          thing it is submitting. */}
      {/* The scheduler starts a dated campaign with nobody there to type the word, so the
          save asks for it when the start would need it (#1009), in the server's sentence. */}
      {!fromFile && answer?.confirm ? (
        <StartConfirmationAsk
          unconfirmed={answer.confirm.unconfirmed}
          radius={answer.confirm.radius}
          label="Type apply to schedule it"
        />
      ) : null}

      {fromFile ? null : (
        <ActionRow>
          {/* Disabled rather than refused after the fact: telling a merchant afterwards
              that their first campaign was too big is telling them after they pressed the
              button. `needsScope` follows the form as it changes; the action refuses the
              same thing for a submit that did not come through here. */}
          <s-button type="submit" variant="primary" disabled={needsScope || undefined}>
            {practice ? "Preview it — nothing will be written" : "Create and preview"}
          </s-button>
        </ActionRow>
      )}

        </PageSections>
      </Form>

      {/* Outside the form, and that is not a detail.
          
          A form cannot contain a form, and the import has one of its own — its two-phase
          dry-run-then-commit is the guard that makes writing prices from a file safe, and
          it posts to `/app/campaigns/import`, whose action, parsing and error reporting
          are untouched by any of this. Rendering it here rather than reimplementing it is
          the whole point: one door for the merchant, one code path for the prices. */}
      {fromFile ? (
        <ImportForm
          heading="The file"
          fetcher={importFetcher}
          action="/app/price-import"
          busy={importFetcher.state !== "idle"}
          ready={importResult?.ready ?? null}
          checkKey={importFetcher.data?.checkKey}
          commitLabel={(ready) => `Create a campaign from ${formatCount(ready)} rows`}
          template={{ href: "/app/campaigns/template.csv", label: "Get a template" }}
          placeholder={`Variant SKU,Variant Price\nCH-1,129.00\nCH-2,149.00`}
          description={
            <s-paragraph>
              <s-text>
                One row per variant: a SKU, barcode or variant ID, then the price. Prices
                are read in {baseCurrency} and must be plain numbers; a row in another
                currency is refused rather than converted. A compare-at column is optional
                and becomes the price shown struck through. A Matrixify export works as it
                is. Checking the file changes nothing — you see what would happen first.
              </s-text>
            </s-paragraph>
          }
        >
          {/* The campaign's name, here and only here on this path: this form posts on its
              own, and the editor's name field is not rendered for a file (#989). */}
          <Field width="medium">
            <s-text-field name="name" label="Campaign name" value={defaultName} />
          </Field>
          {/* Practice, again, for the same reason: the editor's hidden field goes with the
              editor's form, and a practice campaign made from a file came out real and
              appliable (#765). */}
          <input type="hidden" name="practice" value={practice ? "1" : ""} />
        </ImportForm>
      ) : null}

      {/* Every check's answer, and then its report, under the form that asked (#798) — as
          the baseline and cost imports give theirs. The answer was kept only for a refused
          commit (#989), so a check that passed said nothing: its one sentence was dropped,
          and the report it produced sat below the import history table, a table's length
          from the button. A banner is announced as well as shown. */}
      <ImportAnswer answer={importFetcher.data} />

      {importResult ? (
        <ImportReport
          heading={importResult.dryRun ? "What would happen" : "What happened"}
          // Rows read = Ready + Need attention, counted by the importer (#766). The lists
          // it sends stop at 500 each, and their length is what this tile used to show.
          counts={[
            { label: "Rows read", value: importResult.total },
            { label: "Ready", value: importResult.ready },
            { label: "Need attention", value: importResult.problems },
          ]}
          problems={importProblems}
          problemCount={importResult.problems}
          // The rows to fix and re-upload, as the baseline and cost imports offer (#989).
          download={{ filename: "price-import-errors.csv", csv: () => importErrorCsv(importResult) }}
        />
      ) : null}

      {fromFile ? (
        <>
          <PriceImportHistory imports={priceImports} timeZone={importsTimeZone} />

          {/* Moved here with the table it qualifies. Said out loud rather than papered
              over: the gap is real, and a merchant who imports a baseline file and then
              looks for it in a list is owed the reason it is not there. */}
          <HelpNote label="Only price files are listed">
            <s-paragraph>
              Baseline and cost imports do not record a file yet. Their results are shown
              when you run them, on the pages they belong to.
            </s-paragraph>
          </HelpNote>
        </>
      ) : null}

      {/* Beside the rule, not below it.

          This is the panel a merchant came to read, and it lived at the foot of the rule
          section behind a `What this would do` heading — so on a form of this length it
          was reliably off screen while the rule was being typed. Competitors that compute
          a far weaker preview than this one all put it next to the control.

          It is `resolve()`, not an estimate of it: the same planner, the same baselines,
          the draft resolved alongside the shop's other ACTIVE campaigns. The loader
          primes it so the panel arrives populated, and the fetcher replaces it from the
          first keystroke onward.

          Not on the spreadsheet path. The panel prices the *rule* — and with a file
          chosen there is no rule, so what it renders is the arithmetic of whatever the
          controls said before the merchant switched: "3,669 of 3,669 variants would
          change price" beside a form that will do nothing of the kind. The import has its
          own report, and it is about the actual file. Found by opening the page. */}
      {fromFile ? null : (
      <s-section slot="aside" heading="What this would do">
        <DraftPreview
          preview={previewFetcher.data ?? null}
          pending={previewFetcher.state !== "idle"}
          // Named only when there is something to distinguish it from. `previewDraft`
          // prices the base surface; on a shop with catalogues the merchant is reading a
          // card headed "on your storefront" and has more than one.
          surface={priceLists.length > 0 ? `base price · ${baseCurrency}` : undefined}
          // The draft, serialised. The campaign does not exist yet — that is what makes
          // it a draft — so there is no id to link by, and the URL is what lets the full
          // preview be reloaded, bookmarked, or opened in a second tab beside this form.
          fullPreviewHref={fullPreviewHref}
        />
      </s-section>
      )}

      <HelpNote label="Nothing is written yet">
        <s-paragraph>
          Creating a campaign records the rule. The next screen shows exactly which prices
          would change, before anything touches your storefront.
        </s-paragraph>
        <s-paragraph>
          Every change computes from the variant&rsquo;s <strong>baseline</strong>, not its
          current price — so applying twice gives the same result.
        </s-paragraph>
      </HelpNote>
    </PageShell>
  );
}

export function ErrorBoundary() {
  return <RouteBoundary />;
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};

/**
 * A form's fields as a query string, dropping what a preview has no use for.
 *
 * A file input serialises as a `File`, which stringifies to the useless `[object File]`,
 * and the campaign name would put whatever the merchant typed into a URL for no reason.
 * Everything the preview actually reads is a short scalar.
 */
function queryFrom(fields: FormData): string {
  const params = new URLSearchParams();
  for (const [key, value] of fields.entries()) {
    // Nor the word typed to confirm floors below the store's (#816): a link is not a confirmation.
    if (typeof value !== "string" || key === "name" || key === FLOOR_FIELDS.word) continue;
    if (value !== "") params.append(key, value);
  }
  return params.toString();
}

/**
 * Every row the import could not use, in the order they appear in the file.
 *
 * Sorted by line rather than grouped by kind, because a merchant fixing a spreadsheet
 * works down it — and the four categories are already named on each row.
 */
function problemsFrom(result: PriceImportResult | undefined): ImportProblem[] {
  if (!result) return [];

  return [
    ...result.invalid.map((problem) => ({ ...problem, kind: "Will not parse" })),
    ...result.unmatched.map((problem) => ({ ...problem, kind: "No match" })),
    ...result.ambiguous.map((problem) => ({ ...problem, kind: "Matches several" })),
    ...result.duplicates.map((problem) => ({ ...problem, kind: "Listed twice" })),
  ].sort((a, b) => a.line - b.line);
}
