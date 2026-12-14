-- **A yes in a shared chat is the yes of the person who gave it** (ADR 0035, security review 2026-12-14
-- M13). What the assistant made with somebody's consent (`agent_owned_container`) and "stop asking"
-- (`agent_grant`) were keyed by chat, so in a shared chat one person's yes waved the same writes in
-- everybody else's turns. Both are keyed by (chat, person) now; `agent_grant` already recorded who.
--
-- The hand-written half: every row there is today was recorded before the person was, and nearly
-- every chat is prompted by its owner alone, so an existing row is the chat owner's. A row whose chat
-- has gone is gone with it already (the foreign key cascades), so none is left without an owner.
ALTER TABLE "agent_owned_container" ADD COLUMN "user_id" uuid;--> statement-breakpoint
UPDATE "agent_owned_container" AS "owned" SET "user_id" = "chat"."owner_id"
FROM "container" AS "chat" WHERE "chat"."id" = "owned"."chat_id";--> statement-breakpoint
DELETE FROM "agent_owned_container" WHERE "user_id" IS NULL;--> statement-breakpoint
ALTER TABLE "agent_owned_container" ALTER COLUMN "user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_owned_container" ADD CONSTRAINT "agent_owned_container_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_grant" DROP CONSTRAINT "agent_grant_pk";
--> statement-breakpoint
ALTER TABLE "agent_grant" ADD CONSTRAINT "agent_grant_pk" PRIMARY KEY("chat_id","granted_by","tool");--> statement-breakpoint
ALTER TABLE "agent_owned_container" DROP CONSTRAINT "agent_owned_container_pk";
--> statement-breakpoint
ALTER TABLE "agent_owned_container" ADD CONSTRAINT "agent_owned_container_pk" PRIMARY KEY("chat_id","user_id","container_id");
