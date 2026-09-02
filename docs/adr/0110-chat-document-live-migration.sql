-- Applying ADR 0110 to a database that already has `0000_init` (the dev instance).
--
-- `npm run db:migrate` will NOT do this. Drizzle applies a migration only when
-- `lastApplied.created_at < migration.folderMillis`, and folding the change into `0000_init.sql`
-- deliberately left the journal's `when` alone — so the migrator sees nothing to do, prints
-- "Migrations applied." and changes nothing. That is the shape `drizzle-journal-when-ordering`
-- warns about, and it is why this file exists.
--
-- Run it once, by hand, against the live database. A database created from the folded baseline
-- (a fresh clone, a test run) needs none of this and must not be given it.
--
-- Verified on 2026-09-02 by loading the pre-change baseline into a throwaway database, applying
-- this file, and diffing `information_schema.columns`, `pg_indexes` and `pg_constraint` against a
-- database migrated from the folded baseline: identical.
--
-- **This is destructive.** Every conversation in `chat_message` is dropped and nothing carries it
-- into the `chat@1` documents. See the handover notes: on the dev instance those are test chats.

begin;

-- The tables. `cascade` also removes the four foreign keys that pointed at `chat`, which is why
-- they are re-added rather than altered — and why the migration drizzle-kit generated could not be
-- run as written: it tried to drop those constraints separately, after its own cascade had.
drop table if exists "chat_message" cascade;
drop table if exists "chat" cascade;

-- The same four keys, pointing at the container, because that is all a chat is now.
alter table "agent_approval"
    add constraint "agent_approval_chat_id_container_id_fk"
    foreign key ("chat_id") references "public"."container"("id") on delete cascade on update no action;
alter table "agent_grant"
    add constraint "agent_grant_chat_id_container_id_fk"
    foreign key ("chat_id") references "public"."container"("id") on delete cascade on update no action;
alter table "agent_owned_container"
    add constraint "agent_owned_container_chat_id_container_id_fk"
    foreign key ("chat_id") references "public"."container"("id") on delete cascade on update no action;
alter table "chat_turn"
    add constraint "chat_turn_chat_id_container_id_fk"
    foreign key ("chat_id") references "public"."container"("id") on delete cascade on update no action;

-- Three enums that only ever described a message, and left with it. `chat_turn_state` has
-- overlapping values and stays: a turn is still a row.
drop type if exists "public"."agent_mode";
drop type if exists "public"."chat_node_status";
drop type if exists "public"."chat_role";

commit;
