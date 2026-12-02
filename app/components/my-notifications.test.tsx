/**
 * Settings → Notifications → Your own emails (#820): the fields the page's one form saves,
 * and what a person reads before and after saving an address of their own.
 */

import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { MyNotifications } from "./MyNotifications";

function render(props: Partial<Parameters<typeof MyNotifications>[0]> = {}) {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => <MyNotifications mine={null} people={0} lastSent={null} formRef={createRef()} {...props} />,
    },
  ]);
  return renderToStaticMarkup(<Stub />);
}

describe("your own emails", () => {
  it("posts with the page's one form, under names the save reads", () => {
    const html = render();
    expect(html).toContain('name="myEmail"');
    for (const key of ["onPartialOrFailure", "onDrift", "onRevert", "onCompletion", "weeklyDigest"]) {
      expect(html).toContain(`name="mine.${key}"`);
    }
  });

  it("says nothing is sent before an address is saved, and offers no test", () => {
    const html = render();
    expect(html).toContain("You get no emails of your own.");
    expect(html).not.toContain("Send me a test email");
  });

  it("reads back the saved address, offers a test, and counts the other people", () => {
    const html = render({
      mine: { email: "ana@shop.com", onCompletion: false, onPartialOrFailure: true, onDrift: true, onRevert: true, weeklyDigest: false },
      people: 3,
    });
    expect(html).toContain("Your emails go to ana@shop.com.");
    expect(html).toContain("Send me a test email");
    expect(html).toContain("2 other people here get emails of their own.");
  });
});
