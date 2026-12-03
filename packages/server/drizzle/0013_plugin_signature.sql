-- The publisher's signature of the plugin build an installation holds (ADR 0233). Its key is the one the
-- installation is pinned to; null is an unsigned plugin.
ALTER TABLE "plugin" ADD COLUMN "signature" json;
