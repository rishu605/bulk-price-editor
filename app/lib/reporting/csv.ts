/**
 * CSV serialisation and browser-side download.
 *
 * Pure and client-safe on purpose. The obvious way to offer a download is a resource
 * route that returns the file, and inside an embedded app that route cannot
 * authenticate: following the link is a full navigation of the iframe, which drops the
 * App Bridge params, and the loader sees `shop: null`. The merchant gets a blank frame
 * instead of a file.
 *
 * Building the file in the browser from data the page already loaded sidesteps the
 * problem rather than fighting it — there is no request, so there is nothing to
 * authenticate.
 */

/**
 * Cell values a spreadsheet evaluates rather than displays.
 *
 * Excel and Sheets treat a leading `=`, `+`, `-` or `@` as the start of a formula, and
 * quoting does not stop it -- `"=1+1"` is still parsed as one. Tab and carriage return are
 * here because both can carry the cursor into a neighbouring cell where the same applies.
 */
const FORMULA_LEAD = /^[=+\-@\t\r]/;

/**
 * A value the whole of which is an ordinary number.
 *
 * Anchored at both ends deliberately. `-1234` is a price delta and must stay a number a
 * merchant can sum; `-2+3+cmd|' /C calc'!A0` starts the same way and is not a number, so
 * it is neutralised. Matching only the leading character would fail to tell them apart.
 */
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * Quotes a cell, doubling any internal quotes.
 *
 * A leading formula character is prefixed with an apostrophe, which spreadsheets read as
 * "this is text" and do not display. These reports carry product titles, SKUs and vendor
 * names, all of which arrive from Shopify -- which accepts them from suppliers, feeds and
 * other apps. A merchant need not have authored a hostile title for one to reach their
 * catalogue, and the report they open afterwards is about their own store, so nothing about
 * the moment looks untrusted.
 *
 * Numbers are left alone. Prefixing every leading `-` would turn a price-delta column into
 * text and stop a merchant summing it, which is a real cost paid on every export to
 * neutralise a value that was never a formula.
 */
export function csvCell(value: string): string {
  const safe = FORMULA_LEAD.test(value) && !PLAIN_NUMBER.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * Renders a header and rows as CSV text.
 *
 * Every cell is quoted rather than only the ones that look like they need it. Product
 * titles contain commas and inches routinely — `Monitor, 24"` — and a report that
 * corrupts itself on ordinary catalogue data is not a record of anything.
 */
export function toCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [header.map(csvCell).join(",")];
  for (const row of rows) lines.push(row.map(csvCell).join(","));
  return `${lines.join("\n")}\n`;
}

/**
 * Hands the browser a file to save.
 *
 * A temporary anchor rather than navigating: navigation would take the embedded frame
 * with it. The object URL is revoked straight after — without it every export leaks a
 * copy of the file for the lifetime of the page.
 */
export function downloadCsv(filename: string, csv: string): void {
  // A byte-order mark, so Excel opens the file as UTF-8 instead of mangling every
  // accented product title. Numbers and Sheets ignore it. Written as an escape
  // because a literal BOM in source is invisible and lint flags it.
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);

  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  URL.revokeObjectURL(url);
}

/**
 * Fetches a file that is not text -- the whole-store zip (#820) -- and saves it as it came. A
 * refusal is read as text and returned to show beside the button, as `downloadExport` does.
 */
export async function downloadFile(path: string, filename: string): Promise<string | null> {
  const response = await fetch(path);
  if (!response.ok) return (await response.text()).trim() || `The download didn't finish (HTTP ${response.status}). Try again in a moment.`;
  const url = URL.createObjectURL(await response.blob());

  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  URL.revokeObjectURL(url);
  return null;
}

/** Turns a name into something safe to land in a downloads folder. */
export function filenameSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/**
 * Fetches a server export and saves it, or returns why it could not (#819).
 *
 * `fetch` from the embedded app is signed with the session token by App Bridge, which a
 * plain link to the route would not be. A refusal comes back as a sentence -- too many rows,
 * a run still writing -- and is returned for the page to show.
 */
export async function downloadExport(path: string, filename: string): Promise<string | null> {
  const response = await fetch(path);
  const body = await response.text();
  if (!response.ok) return body.trim() || `The export didn't finish (HTTP ${response.status}). Try again in a moment.`;
  downloadCsv(filename, body);
  return null;
}
