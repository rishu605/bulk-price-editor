/**
 * The editor's Repeats fields (#815): named as `recurrenceFromFields` reads them, and showing
 * only what the chosen repeat needs.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RepeatFields } from "./RepeatFields";

const times = { firstDate: "2026-10-19", start: "09:00", end: "17:00", endDays: 0 };

describe("the Repeats fields", () => {
  it("offers the four choices, and nothing else for a sale that doesn't repeat", () => {
    const html = renderToStaticMarkup(<RepeatFields />);
    expect(html).toContain('name="repeat"');
    for (const value of ['value=""', 'value="weekly"', 'value="monthly"', 'value="interval"']) expect(html).toContain(value);
    expect(html).not.toContain('name="repeatDay"');
    expect(html).not.toContain('name="repeatUntil"');
  });

  it("shows a weekly rule's days ticked, and its last day", () => {
    const html = renderToStaticMarkup(<RepeatFields initial={{ freq: "WEEKLY", byDay: ["MO", "FR"], until: "2026-12-31", times }} />);
    expect(html.match(/name="repeatDay"/g)).toHaveLength(7);
    expect(html).toContain('name="repeatUntil"');
    expect(html).toContain('value="2026-12-31"');
    expect(html).not.toContain('name="repeatEvery"');
  });

  it("asks every how many days only for that choice", () => {
    const html = renderToStaticMarkup(<RepeatFields initial={{ freq: "INTERVAL", intervalDays: 10, times }} />);
    expect(html).toContain('name="repeatEvery"');
    expect(html).not.toContain('name="repeatDay"');
  });
});
