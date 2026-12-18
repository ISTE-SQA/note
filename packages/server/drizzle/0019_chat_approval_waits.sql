-- **A chat's question waits for its answer** (ADR 0235). An approval asked in a conversation is no
-- longer refused after ten minutes: it stays until the person answers it, the turn is stopped, or the
-- chat is gone. A workflow's `ask` keeps its lapse, so the column stays and is null for a chat's.
--
-- The hand-written half: a question already waiting in a chat stops lapsing too.
ALTER TABLE "agent_approval" ALTER COLUMN "expires_at" DROP NOT NULL;--> statement-breakpoint
UPDATE "agent_approval" SET "expires_at" = NULL WHERE "chat_id" IS NOT NULL AND "state" = 'pending';
