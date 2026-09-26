-- An APK is a release the instance serves (ADR 0101), so `release_platform` gains a value.
--
-- ADD VALUE and not a rewritten type: the enum is referenced by `desktop_release.platform`, and
-- replacing the type would mean a new type, a column rewrite and a drop, for one label. It runs
-- inside the migrator's transaction because the value is only added here and never used in the same
-- transaction, which is the one thing PostgreSQL refuses (and refuses only below 12 at all).
ALTER TYPE "public"."release_platform" ADD VALUE 'android';