/**
 * Each staff member's own email notifications (#820, PRD A-4.7 "per-user preferences").
 *
 * The store has one address in Settings, and everybody who wanted to hear about a run had to
 * share it: a mailing list, or one person forwarding. Now each person signed in to the app can
 * add their own address and choose their own notifications, beside the store's. The store
 * address keeps getting exactly what it chose.
 *
 * A person is the staff id the session token carries (`staff:<sub>`, the audit log's actor).
 * Offline tokens give the app no staff email or name, so the address is one they type, and
 * each person sees and changes only their own.
 */

import prisma from "../db.server";
import { preferenceFor, type PreferenceKey } from "../lib/notifications/choices";
import type { Notification } from "../lib/notifications/templates";

/** One person's choices, as Settings edits them. */
export interface StaffPreferences extends Record<PreferenceKey, boolean> {
  email: string;
}

/** Whether this actor is a person the app can keep preferences for. */
export function isStaff(actor: string): boolean {
  return actor.startsWith("staff:") && actor.length > "staff:".length;
}

/** The signed-in person's own choices, or null when they have none. */
export async function readStaffPreferences(shopId: string, staffId: string): Promise<StaffPreferences | null> {
  if (!isStaff(staffId)) return null;
  const row = await prisma.staffNotificationPreference.findUnique({
    where: { shopId_staffId: { shopId, staffId } },
    select: { email: true, onCompletion: true, onPartialOrFailure: true, onDrift: true, onRevert: true, weeklyDigest: true },
  });
  return row;
}

/** How many people get emails of their own, for Settings to say so. */
export async function staffRecipientCount(shopId: string): Promise<number> {
  return prisma.staffNotificationPreference.count({ where: { shopId } });
}

/**
 * Saves one person's choices, or removes them when `preferences` is null, and records what
 * moved in the activity log as the person who did it.
 */
export async function writeStaffPreferences(
  shopId: string,
  staffId: string,
  preferences: StaffPreferences | null,
): Promise<void> {
  if (!isStaff(staffId)) return;
  const where = { shopId_staffId: { shopId, staffId } };
  const before = await readStaffPreferences(shopId, staffId);

  if (!preferences) {
    if (!before) return;
    await prisma.$transaction([
      prisma.staffNotificationPreference.delete({ where }),
      prisma.auditLogEntry.create({
        data: { shopId, actor: staffId, action: "settings.notifications.mine_removed", entity: "Shop", entityId: shopId, before: before as never },
      }),
    ]);
    return;
  }

  const moved = (Object.keys(preferences) as (keyof StaffPreferences)[]).filter((key) => before?.[key] !== preferences[key]);
  if (moved.length === 0) return;

  // The first summary is a week after turning it on, as for the store's (#713): set when it is
  // switched on, kept while it stays on, cleared when it goes off.
  const digestEnabledAt = !preferences.weeklyDigest ? null : before?.weeklyDigest ? undefined : new Date();
  await prisma.$transaction([
    prisma.staffNotificationPreference.upsert({
      where,
      create: { shopId, staffId, ...preferences, digestEnabledAt: digestEnabledAt ?? null },
      update: { ...preferences, ...(digestEnabledAt === undefined ? {} : { digestEnabledAt }) },
    }),
    prisma.auditLogEntry.create({
      data: {
        shopId,
        actor: staffId,
        action: "settings.notifications.mine",
        entity: "Shop",
        entityId: shopId,
        before: (before ? Object.fromEntries(moved.map((key) => [key, before[key]])) : null) as never,
        after: Object.fromEntries(moved.map((key) => [key, preferences[key]])) as never,
      },
    }),
  ]);
}

/**
 * The people who want this notification, by address: each address once, and none that is
 * the store's own, which `notify` has already sent to. A test email is the store address's
 * own, from Settings' button, and goes to nobody here.
 */
export async function staffRecipientsFor(
  shopId: string,
  notification: Notification,
  storeAddress: string | null,
): Promise<string[]> {
  const key = preferenceFor(notification.kind);
  if (key === null) return [];
  const rows = await prisma.staffNotificationPreference.findMany({
    where: { shopId, [key]: true },
    orderBy: { createdAt: "asc" },
    select: { email: true },
  });
  return uniqueAddresses(rows.map((row) => row.email), storeAddress);
}

/** Addresses once each, case aside, leaving out `exclude`. */
export function uniqueAddresses(addresses: readonly string[], exclude: string | null): string[] {
  const seen = new Set(exclude ? [exclude.trim().toLowerCase()] : []);
  const out: string[] = [];
  for (const address of addresses) {
    const key = address.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(address.trim());
  }
  return out;
}

/**
 * When the earliest of the people who want the weekly summary turned it on, for a store
 * whose own address does not want it, or null when nobody does.
 */
export async function staffDigestSince(shopId: string): Promise<{ wanted: boolean; enabledAt: Date | null }> {
  const first = await prisma.staffNotificationPreference.findFirst({
    where: { shopId, weeklyDigest: true },
    orderBy: { digestEnabledAt: "asc" },
    select: { digestEnabledAt: true },
  });
  return { wanted: first !== null, enabledAt: first?.digestEnabledAt ?? null };
}
