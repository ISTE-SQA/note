-- The plugin manifest becomes `json` rather than `jsonb` (see `schema.ts`).
--
-- `jsonb` reorders keys, shortest first, and a manifest carries JSON Schemas that are rendered as
-- forms in the order their properties are declared. Existing rows have already lost that order — the
-- conversion cannot recover it — so `npm run plugins:sync` afterwards re-fetches every manifest from
-- its origin, which is where the order still is.
ALTER TABLE "plugin" ALTER COLUMN "manifest" SET DATA TYPE json;