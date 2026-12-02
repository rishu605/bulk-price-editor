/**
 * How long a run is likely to take on this store, from how its own runs have gone (#829).
 *
 * A scheduled sale starts when its apply finishes, and on a large catalogue that is twenty
 * minutes after the advertised start; its end waits for that apply too. The estimate is the
 * store's own observed rate -- prices written a minute by its recent finished runs, the median
 * so one slow run under a busy queue does not set it -- applied to the campaign's size.
 *
 * No finished runs to go on, no estimate. #790 and `duration.ts` refuse to guess Shopify's bulk
 * queue from nothing, and an estimate a merchant plans a sale around is worse wrong than absent.
 */

import { countOf, formatCount } from "../format/display";

/** A finished whole-campaign run, as much as its rate needs. */
export interface FinishedRun {
  rows: number;
  startedAt: Date;
  finishedAt: Date;
}

/** Below these a run's rate mostly measures its setup, not its writing. */
const MIN_ROWS = 50;
const MIN_MS = 5_000;

/** The store's rate in prices a minute, or null with fewer than two runs worth measuring. */
export function storeRate(runs: readonly FinishedRun[]): number | null {
  const rates = runs
    .filter((run) => run.rows >= MIN_ROWS && run.finishedAt.getTime() - run.startedAt.getTime() >= MIN_MS)
    .map((run) => run.rows / ((run.finishedAt.getTime() - run.startedAt.getTime()) / 60_000))
    .sort((a, b) => a - b);
  if (rates.length < 2) return null;
  const middle = Math.floor(rates.length / 2);
  return rates.length % 2 ? rates[middle]! : (rates[middle - 1]! + rates[middle]!) / 2;
}

/** Whole minutes to write `rows` at `rate`, at least one; null without a rate. */
export function estimateMinutes(rows: number, rate: number | null): number | null {
  if (rate === null || rate <= 0 || rows <= 0) return null;
  return Math.max(1, Math.ceil(rows / rate));
}

/** The longest a start is brought forward: past this, the estimate is the problem. */
export const MAX_LEAD_MINUTES = 240;

/**
 * How early to begin applying so prices are live at the start: the estimate with a quarter
 * again for margin, as a run's pace varies with Shopify's load. Null without an estimate.
 */
export function applyLeadMinutes(rows: number, rate: number | null): number | null {
  const minutes = estimateMinutes(rows, rate);
  return minutes === null ? null : Math.min(MAX_LEAD_MINUTES, Math.ceil(minutes * 1.25));
}

/**
 * Said on the campaign page when its window is shorter than applying and reverting it is
 * likely to take (#829): saved anyway, as the owner chose, because the merchant may know
 * something the estimate does not. Null when it fits, or there is nothing to estimate from.
 */
export function shortWindowWarning(windowMinutes: number, rows: number, rate: number | null): string | null {
  const minutes = estimateMinutes(rows, rate);
  if (minutes === null || windowMinutes >= 2 * minutes) return null;
  return (
    `On this store, runs have written about ${formatCount(Math.round(rate!))} prices a minute, so applying ` +
    `${formatCount(rows)} prices takes about ${countOf(minutes, "minute")} and reverting them about the same. That is ` +
    `longer than this ${formatCount(windowMinutes)}-minute window: prices will go live late and come back late. ` +
    "A longer window, a smaller scope, or Start early will help."
  );
}
