-- ADR: a chat lives in an ordinary folder, and which folder new ones go in is a per-user preference.
--
-- The `chats` type is gone from the registry, so every row still carrying it would be a container
-- whose type nothing declares — unopenable and undeletable through the tree. It becomes a directory,
-- keeping the glyph its type used to supply so the folder does not silently change appearance.
UPDATE "container" SET "type" = 'directory', "icon" = COALESCE("icon", 'sparkles') WHERE "type" = 'chats';

-- Each of those folders was somebody's default. Point their owner at it, without disturbing any other
-- preference already in the column.
UPDATE "user" SET "settings" = "settings" || jsonb_build_object('defaultChatFolderId', folder.id)
FROM (
    SELECT DISTINCT ON ("owner_id") "owner_id", "id"
    FROM "container"
    WHERE "icon" = 'sparkles' AND "type" = 'directory' AND "deleted_at" IS NULL AND "title" = 'Chats'
    ORDER BY "owner_id", "created_at"
) AS folder
WHERE "user"."id" = folder."owner_id";
