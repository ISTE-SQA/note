ALTER TABLE "container" ADD COLUMN "link_target_id" uuid;--> statement-breakpoint
ALTER TABLE "container" ADD CONSTRAINT "container_link_target_id_container_id_fk" FOREIGN KEY ("link_target_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "container_link_target_idx" ON "container" ("link_target_id") WHERE link_target_id is not null;--> statement-breakpoint
-- The folder chats live in is a type of its own now (a `chats` holds chats and nothing else), so the
-- one every existing account already has -- made when its owner first opened the agent -- becomes one.
UPDATE "container" SET "type" = 'chats', "plugin_id" = 'note.core'
WHERE "type" = 'directory' AND "title" = 'Chats'
  AND EXISTS (SELECT 1 FROM "container" parent WHERE parent.id = "container".parent_id AND parent.parent_id IS NULL);
--> statement-breakpoint
-- Chats wear the same spark as the button that opens the agent. The icon is stored per container --
-- it is a thing its owner may change -- so the ones already made are moved off the old default.
UPDATE "container" SET "icon" = 'sparkles' WHERE "type" IN ('chat', 'chats') AND "icon" = 'bot';
