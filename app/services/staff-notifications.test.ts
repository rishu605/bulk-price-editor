import { describe, expect, it } from "vitest";

import { isStaff, uniqueAddresses } from "./staff-notifications.server";

describe("who gets a staff member's email (#820)", () => {
  it("sends each address once, case aside, and none the store already sent to", () => {
    expect(uniqueAddresses(["ana@shop.com", "ANA@shop.com", " ben@shop.com ", "ops@shop.com"], "Ops@Shop.com")).toEqual([
      "ana@shop.com",
      "ben@shop.com",
    ]);
    expect(uniqueAddresses(["ana@shop.com", ""], null)).toEqual(["ana@shop.com"]);
  });

  it("keeps choices only for a person the session token names", () => {
    expect(isStaff("staff:gid://shopify/StaffMember/42")).toBe(true);
    // A token with no subject is attributed to the shop domain: nobody in particular.
    expect(isStaff("boltify-apps.myshopify.com")).toBe(false);
    expect(isStaff("staff:")).toBe(false);
  });
});
