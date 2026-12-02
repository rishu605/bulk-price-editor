-- Each staff member's own email notifications (#820, PRD A-4.7 "per-user preferences").
--
-- Beside the store's one address in `shops.settings.notifications`, which is unchanged. Keyed
-- by the staff id the session token carries, since offline tokens give no staff email.
--
-- Expand only: a new table the previous release neither reads nor writes. Rolled back one
-- version, staff members stop getting their own emails and the store address carries on.
CREATE TABLE "staff_notification_preferences" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "onCompletion" BOOLEAN NOT NULL DEFAULT false,
    "onPartialOrFailure" BOOLEAN NOT NULL DEFAULT true,
    "onDrift" BOOLEAN NOT NULL DEFAULT true,
    "onRevert" BOOLEAN NOT NULL DEFAULT true,
    "weeklyDigest" BOOLEAN NOT NULL DEFAULT false,
    "digestEnabledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_notification_preferences_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "staff_notification_preferences_shopId_staffId_key" ON "staff_notification_preferences"("shopId", "staffId");

ALTER TABLE "staff_notification_preferences" ADD CONSTRAINT "staff_notification_preferences_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
