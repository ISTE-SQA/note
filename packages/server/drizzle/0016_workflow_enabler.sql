-- **A triggered run acts as the person who turned the workflow on** (ADR 0112, security review
-- 2026-12-14 H5). It acted as the workflow's owner, while `enabled` lives in a graph any `edit` grantee
-- may write, and a grantee with `edit` on any folder could create a workflow there (it takes the
-- folder owner's id), turn it on and have it run with everything the owner can reach. The person whose
-- update over the sync socket flips `enabled` to true is recorded here; no row, no subscriptions.
CREATE TABLE "workflow_enabler" (
	"workflow_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"enabled_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_enabler" ADD CONSTRAINT "workflow_enabler_workflow_id_container_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_enabler" ADD CONSTRAINT "workflow_enabler_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The hand-written half. Every workflow there is today was enabled under the old rule, which ran it as
-- its owner, so the owner is recorded as its enabler and the workflows that run now go on running
-- exactly as before. That includes the disabled ones and the ones in the trash: a row beside a
-- workflow that is off is never read, because turning it on records whoever does it (and a write that
-- is not a person's clears it), and the first settle of a disabled graph deletes it.
INSERT INTO "workflow_enabler" ("workflow_id", "user_id")
SELECT "id", "owner_id" FROM "container" WHERE "type" = 'workflow' AND "owner_id" IS NOT NULL
ON CONFLICT DO NOTHING;
