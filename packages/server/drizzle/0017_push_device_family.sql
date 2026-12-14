-- **A push registration lives as long as the session it was made on** (ADR 0211, security review
-- 2026-12-14 M8). A row was keyed on the account and the FCM token only, so a sign-out, a revoked
-- device, a password change or a disabled account left the phone receiving every notification, sealed
-- with a key it still held. The row now carries the session family of the access token that registered
-- it; revoking the family deletes the row, and a family no longer live is never pushed to.
--
-- Existing rows get no family: nothing records which session registered them. They are kept, and
-- bound at the device's next registration, which every start of the phone's Node makes. Until then a
-- row with no family is deleted whenever any family of its account is revoked — it may have been that
-- one — and its phone registers again at its next start if it is still signed in.
ALTER TABLE "push_device" ADD COLUMN "family_id" uuid;--> statement-breakpoint
CREATE INDEX "push_device_family" ON "push_device" USING btree ("family_id");
