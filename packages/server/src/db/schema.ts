/* eslint-disable max-lines -- drizzle-kit reads the schema from this one file (drizzle.config.ts), and it is declarations only: one table each, nothing to separate but the list. */
import type { UserSettings } from "@note/protocol";
import { searchVectorSql } from "@note/search-sql";
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
    bigint,
    bigserial,
    boolean,
    check,
    customType,
    index,
    integer,
    json,
    jsonb,
    pgEnum,
    pgTable,
    primaryKey,
    text,
    timestamp,
    uniqueIndex,
    uuid
} from "drizzle-orm/pg-core";

/** `bytea` as a plain Uint8Array. Drizzle's own bytea helper is newer than the version pinned here. */
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
    dataType: () => "bytea",
    toDriver: (value) => Buffer.from(value),
    fromDriver: (value) => new Uint8Array(value)
});

/**
 * `tsvector`, which the application never reads or writes — the column is generated, and queries
 * compare it against a `tsquery`. It is declared only so the migration generator emits it.
 */
const tsvector = customType<{ data: string; driverData: string }>({
    dataType: () => "tsvector"
});

/**
 * Identities and sessions, then containers, ACLs, CRDT storage and blobs, then the tables built on
 * them, each under a `// ---` heading of its own.
 *
 * Conventions:
 * - Primary keys are UUIDv7 generated in the application (`uuidv7()`), not by the database, so an id
 *   exists before the row does and can be referenced while building a transaction.
 * - Every timestamp is `timestamptz`. There is no local time anywhere in this system.
 * - Secrets are stored hashed (`*_hash`) and never returned by any query that feeds a response.
 */

export const userRole = pgEnum("user_role", ["admin", "member"]);
export const identityProvider = pgEnum("identity_provider", ["local", "oidc"]);

const createdAt = timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
/**
 * `created_at` for a row the change feed reads a settle window off (ADR 0103): `crdt_update`,
 * `crdt_snapshot` and `container_removal`. **The time the row was written, not the time its
 * transaction began** — `clock_timestamp()` rather than `now()`. The window assumes a row's time is
 * when its number was drawn; under `now()` a transaction that ran for longer than the window wrote rows
 * that looked settled the instant they committed, and a lower number still in flight elsewhere was
 * stepped over. `container.updated_at` is the same time, set by the `container_rev` trigger
 * (`drizzle/0014_settle_clock.sql`).
 */
const writtenAt = timestamp("created_at", { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`);

export const users = pgTable(
    "user",
    {
        id: uuid("id").primaryKey(),
        email: text("email").notNull(),
        displayName: text("display_name").notNull(),
        role: userRole("role").notNull().default("member"),
        /**
         * Null for accounts that only ever authenticate through an external identity provider.
         * Argon2id, encoded in PHC string format (the parameters travel with the hash).
         */
        passwordHash: text("password_hash"),
        /** Base32 TOTP secret. Present but unconfirmed during enrolment; `totpEnabled` is the gate. */
        totpSecret: text("totp_secret"),
        totpEnabled: boolean("totp_enabled").notNull().default(false),
        /**
         * The platform's own per-user preferences (`UserSettings`). A column rather than a table
         * because these are a handful of scalars read on every `/api/auth/me`; a plugin's per-user
         * settings live in `plugin_user_setting` instead, so that uninstalling takes them with it.
         */
        settings: jsonb("settings").$type<UserSettings>().notNull().default({}),
        /** Set instead of deleting: a disabled account keeps its containers and its authorship. */
        disabledAt: timestamp("disabled_at", { withTimezone: true }),
        createdAt,
        updatedAt
    },
    (table) => [
        // Case-insensitive uniqueness. Addresses are stored as typed but compared folded, because
        // nobody remembers whether they signed up as Firstname.Lastname or firstname.lastname.
        uniqueIndex("user_email_lower_unique").on(sql`lower(${table.email})`)
    ]
);

/**
 * One row per way a user can prove who they are. `local` rows exist for password accounts so that
 * adding OIDC later is a new row, not a migration of the user table.
 */
export const identities = pgTable(
    "identity",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        provider: identityProvider("provider").notNull(),
        /** Provider-scoped subject: the user id for `local`, the OIDC `sub` claim otherwise. */
        subject: text("subject").notNull(),
        /** Free-form provider metadata (issuer, tenant, raw claims of interest). */
        metadata: text("metadata"),
        createdAt
    },
    (table) => [
        uniqueIndex("identity_provider_subject_unique").on(table.provider, table.subject),
        index("identity_user_idx").on(table.userId)
    ]
);

/**
 * A refresh-token family. Rotation replaces the row's hash on every use; presenting a hash that was
 * already replaced means the token leaked, and the whole family is revoked at once.
 */
export const sessions = pgTable(
    "session",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        /** Constant across rotations. Revoking a family logs out that one device. */
        familyId: uuid("family_id").notNull(),
        /** SHA-256 of the refresh token. The token itself only ever exists in the cookie. */
        tokenHash: text("token_hash").notNull(),
        userAgent: text("user_agent"),
        ip: text("ip"),
        issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
        /** Set when this token was rotated away or the family was revoked. */
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        replacedBy: uuid("replaced_by")
    },
    (table) => [
        uniqueIndex("session_token_hash_unique").on(table.tokenHash),
        index("session_user_idx").on(table.userId),
        index("session_family_idx").on(table.familyId),
        index("session_expires_idx").on(table.expiresAt)
    ]
);

/** Accounts are created by invitation only; this is the whole of the signup path. */
export const invites = pgTable(
    "invite",
    {
        id: uuid("id").primaryKey(),
        email: text("email").notNull(),
        role: userRole("role").notNull().default("member"),
        tokenHash: text("token_hash").notNull(),
        createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
        createdAt,
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
        redeemedUserId: uuid("redeemed_user_id").references(() => users.id, { onDelete: "set null" })
    },
    (table) => [
        uniqueIndex("invite_token_hash_unique").on(table.tokenHash),
        index("invite_email_idx").on(sql`lower(${table.email})`)
    ]
);

/**
 * A registered public-key credential (ADR 0068). One row per authenticator per account: a person has
 * a laptop, a phone and possibly a security key, and each is a separate credential that can be
 * removed on its own.
 *
 * `credential_id` is the authenticator's own identifier, base64url as the browser hands it over, and
 * it is unique across the **instance** rather than per user: a credential id names a key pair, and
 * two accounts claiming the same one means somebody is replaying a registration.
 */
export const webauthnCredentials = pgTable(
    "webauthn_credential",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        credentialId: text("credential_id").notNull(),
        /** COSE-encoded, as the authenticator produced it. Public: it is stored in the clear. */
        publicKey: bytea("public_key").notNull(),
        /**
         * The authenticator's use counter. A value that fails to advance is how a cloned hardware key
         * is caught; a synced passkey reports zero for ever, which is why this cannot simply be
         * required to increase. See `PasskeyService.verifyLogin`.
         */
        counter: bigint("counter", { mode: "number" }).notNull().default(0),
        /** `usb`, `internal`, `hybrid` … — the browser's hint about how to reach it next time. */
        transports: jsonb("transports").$type<string[]>().notNull().default([]),
        /** The authenticator model, when it declared one. Kept for the label and for support calls. */
        aaguid: text("aaguid"),
        label: text("label").notNull(),
        /** `multiDevice` is a synced passkey, `singleDevice` one that dies with its authenticator. */
        deviceType: text("device_type").notNull().default("singleDevice"),
        backedUp: boolean("backed_up").notNull().default(false),
        createdAt,
        lastUsedAt: timestamp("last_used_at", { withTimezone: true })
    },
    (table) => [
        uniqueIndex("webauthn_credential_id_unique").on(table.credentialId),
        index("webauthn_credential_user_idx").on(table.userId)
    ]
);

/**
 * A challenge waiting for an answer. A row rather than a cookie or a Redis key for the reason the
 * `session` table is one: it is the record of an authentication attempt, and the place to look when
 * somebody asks why a sign-in failed.
 *
 * `user_id` is null for a login challenge — a discoverable credential is what says who is signing in,
 * so at the moment the challenge is issued nobody has claimed to be anyone yet.
 */
export const webauthnChallenges = pgTable(
    "webauthn_challenge",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
        /** `register` or `login`. An answer to one is never accepted as an answer to the other. */
        purpose: text("purpose").notNull(),
        challenge: text("challenge").notNull(),
        createdAt,
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
    },
    (table) => [index("webauthn_challenge_expires_idx").on(table.expiresAt)]
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
export type IdentityRow = typeof identities.$inferSelect;
export type WebauthnCredentialRow = typeof webauthnCredentials.$inferSelect;
export type WebauthnChallengeRow = typeof webauthnChallenges.$inferSelect;

// --- containers ------------------------------------------------------------------------------------

export const subjectType = pgEnum("subject_type", ["user", "group"]);
export const permissionLevel = pgEnum("permission_level", ["view", "edit", "admin"]);
export const blobSafety = pgEnum("blob_safety", ["safe", "unsafe"]);
export const blobStatus = pgEnum("blob_status", ["pending", "ready"]);
/**
 * How far text extraction got. `unsupported` is a final answer, not a failure: a PNG with no OCR
 * sidecar configured has no text and never will, and retrying it forever would be the bug.
 */
export const blobExtractionStatus = pgEnum("blob_extraction_status", ["pending", "ready", "unsupported", "failed"]);
export const exportJobStatus = pgEnum("export_job_status", ["queued", "running", "done", "failed"]);
/**
 * A container owns two CRDT documents at most: its own content, and — for a root — the movable tree
 * describing the hierarchy beneath it. Both live in the same update/snapshot tables,
 * discriminated by this column, so compaction and loading are written once.
 */
export const crdtDocKind = pgEnum("crdt_doc_kind", ["content", "tree"]);

export const containers = pgTable(
    "container",
    {
        id: uuid("id").primaryKey(),
        type: text("type").notNull(),
        pluginId: text("plugin_id").notNull(),
        /**
         * Denormalised from the tree CRDT, which is authoritative. Kept in SQL because the sidebar,
         * search and every ACL walk need the structure without loading a document.
         */
        parentId: uuid("parent_id"),
        /** The root this container belongs to; equals `id` for a root. Makes subtree queries cheap. */
        rootId: uuid("root_id").notNull(),
        /**
         * Fractional index among siblings, mirrored from the tree CRDT. Compared as text — and the
         * column carries `COLLATE "C"`, applied by the hand-written tail of `drizzle/0000_init.sql`,
         * which drizzle-kit does not model and therefore neither generates nor reverts. Without it
         * Postgres's `en_US.utf8` sorts "a0" before "Zz"
         * while JavaScript (and `compareSiblings`, and the fractional-indexing scheme itself) sorts
         * them the other way round, so a "move to the front" landed at the back on the server.
         */
        sortKey: text("sort_key").notNull(),
        title: text("title").notNull().default(""),
        icon: text("icon"),
        /**
         * A palette *name* (`amber`), never a hex value: the shell resolves it per theme, so a colour
         * chosen in daylight is still legible at night. An unrecognised name resolves to no colour,
         * exactly as an unknown icon name resolves to the fallback glyph, so no check constraint.
         */
        color: text("color"),
        ownerId: uuid("owner_id")
            .notNull()
            .references(() => users.id, { onDelete: "restrict" }),
        /**
         * Set on a **link**: a container that is a second name for another one, somewhere else in the
         * tree. The row is real — it has a parent, a place among its siblings and an ACL of its
         * own — and everything else about it, its title, its icon and its content, is the target's.
         *
         * `on delete cascade`: a link to something that no longer exists is not a link, it is a hole.
         */
        linkTargetId: uuid("link_target_id").references((): AnyPgColumn => containers.id, { onDelete: "cascade" }),
        /** Type-specific settings for `requiresConfiguration` types (mail account, wiki URL, chat login). */
        config: jsonb("config"),
        createdAt,
        updatedAt,
        /**
         * **The dates of the thing itself, where it is from** (ADR 0184), and null for anything that
         * is from here.
         *
         * The two above are this instance's own and stay that way: `updated_at` is what the search
         * sweep detects staleness with, what a cache key is built from and what somebody debugging a
         * mirror reads, and ADR 0103 already said what it is for — *"`container.updated_at` exists
         * and is for people; this is for readers"*. Backdating it would have cost all three to answer
         * one question.
         *
         * These are that question. A mirror writes them — a message's sent time, a mail's date, a
         * wiki page's first and latest revision — and every date a person is shown or filters by is
         * `coalesce(source_*, ours)`. Nullable, because "this is from here" is a real answer and not
         * a missing value, and because two columns of copied timestamps on 54,000 local rows would be
         * a lie repeated per row.
         *
         * Written **only** on insert and on an explicit patch: no trigger, nothing derived. A
         * platform write that knows nothing about the upstream — a move, a rename, a restore — leaves
         * them exactly as they were, which is the whole difference between this and the field it
         * would otherwise have had to borrow.
         */
        sourceCreatedAt: timestamp("source_created_at", { withTimezone: true }),
        sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),
        /** Soft delete: containers go to the trash, and the trash is a view over this column. */
        deletedAt: timestamp("deleted_at", { withTimezone: true }),
        /**
         * Who sent it to the trash — and, because it is set on the **subject of the delete only**,
         * which row that was.
         *
         * Deleting a folder marks its whole subtree with `deleted_at` and sets this on the folder
         * alone, so the trash lists one entry rather than five hundred. `restore` clears it again.
         *
         * **It is the listing's key and not the sweep's.** A plugin service's delete leaves it null,
         * and so does everything deleted before the column existed; the sweep therefore collects the
         * top of every trashed region instead, and a row with no `deleted_by` is one that ends without
         * ever having been in anybody's trash panel. See `TrashService.collect`.
         *
         * `on delete set null` rather than cascade: an account being removed must not take somebody's
         * pending trash with it. The entry loses its owner and the retention clock keeps running,
         * which is the right end for both.
         */
        deletedBy: uuid("deleted_by").references(() => users.id, { onDelete: "set null" }),
        /**
         * **The instance's clock, as this row last saw it** (ADR 0103).
         *
         * A single `bigint` drawn from `note_change_seq`, the sequence `crdt_update.seq` also draws
         * from — so one number orders every change this platform makes to a container or to a
         * document, and "what has happened since I last looked" is one comparison against one
         * watermark rather than a question per table.
         *
         * **Set by a trigger, not by application code.** `rev` has to move on *every* write to this
         * table or a reader that trusts it silently misses one, and there are more than thirty places
         * that update a container — the tree reconciler, the projection, the mirrors, the sharing
         * service. A `before insert or update` trigger cannot be forgotten by the next one. The
         * trigger and the sequence are in the hand-written tail of `drizzle/0000_init.sql`, with the
         * `COLLATE "C"`, because drizzle-kit models neither.
         *
         * **A timestamp would not do**, which is why this is not `updated_at`. Two transactions can
         * commit in an order their clocks disagree about, two rows can share a millisecond, and a
         * watermark that is a time is a watermark that quietly skips whatever landed inside its own
         * resolution. A sequence has neither problem.
         *
         * **What it cannot do is report a removal**, because a hard-deleted row is not there to have a
         * `rev`. That is what {@link containerRemovals} is for (ADR 0103): the one thing a copy could
         * not learn from this number, written down beside it on the same clock.
         */
        rev: bigint("rev", { mode: "number" }).notNull().default(0),
        /**
         * **What a folder's filter box matches** (ADR 0224), for the types that ask for more than the title: the
         * title and the config fields the type's manifest names in `filterFields`, one per line (a
         * mail's subject, sender and recipients). A link holds its target's, as it shows its target's
         * title. Null for every other row, which keeps the index below to the types that need it.
         *
         * **Set by a trigger, never by application code** — the same argument as `rev`: a mail is
         * written from the mirror, the projection and the tree service, and a column that one of them
         * forgot would be a filter that silently misses mail. The trigger reads the declared fields
         * from {@link containerFilterFields}; both are in `drizzle/0010_container_filter_text.sql`.
         *
         * Not in the DTO. It is a copy of what the row already says, kept for the index.
         */
        filterText: text("filter_text")
    },
    (table) => [
        index("container_parent_sort_idx").on(table.parentId, table.sortKey),
        // The folder filter over `filter_text` (`ContainerService.children`): a trigram index, which is
        // what a "contains" match can use. Partial, so only the types that declare filter fields — and
        // the links to them — are in it.
        index("container_filter_text_trgm_idx")
            .using("gin", sql`${table.filterText} gin_trgm_ops`)
            .where(sql`filter_text is not null`),
        index("container_root_idx").on(table.rootId),
        index("container_owner_idx").on(table.ownerId),
        index("container_type_idx").on(table.type),
        // The sidebar and the trash both filter on it, and almost every row is null.
        index("container_deleted_idx")
            .on(table.deletedAt)
            .where(sql`deleted_at is not null`),
        // The trash listing: `deleted_by = me`, newest first. Partial, because almost every row is
        // null — and the **sweep** does not use it, deliberately: it collects the top of every trashed
        // region rather than every subject, because everything deleted before this column existed has
        // no subject and neither does anything a plugin service deletes.
        index("container_trash_idx")
            .on(table.deletedBy, table.deletedAt)
            .where(sql`deleted_by is not null`),
        // "Everything that changed since N", which is the only question asked of `rev`.
        index("container_rev_idx").on(table.rev),
        // Read when a container is deleted, to find the links that pointed at it. Also almost all null.
        index("container_link_target_idx")
            .on(table.linkTargetId)
            .where(sql`link_target_id is not null`)
    ]
);

/**
 * Each container type's `filterFields` (the manifest's), as the `filter_text` trigger reads them.
 *
 * A copy of the type registry's answer, written by `ContainerTypeRegistry` whenever it loads one —
 * the trigger cannot ask the registry, and reading every enabled manifest per inserted row would put
 * twenty kilobytes of JSON on the path of every mirrored mail. A type with no fields has no row.
 */
export const containerFilterFields = pgTable("container_filter_field", {
    type: text("type").primaryKey(),
    paths: text("paths").array().notNull()
});

/**
 * Embeds. The edge also lives inside the source's CRDT document — that copy is what
 * makes undo and copy-paste behave — and this table is the queryable mirror, for backlinks and for
 * refusing to hard-delete something that is still embedded somewhere.
 */
export const containerReferences = pgTable(
    "container_reference",
    {
        id: uuid("id").primaryKey(),
        sourceContainerId: uuid("source_container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        targetContainerId: uuid("target_container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        mode: text("mode").notNull().default("embed"),
        /** Opaque to the platform; the source plugin decides what it addresses. */
        placement: text("placement"),
        createdAt
    },
    (table) => [
        index("container_reference_source_idx").on(table.sourceContainerId),
        index("container_reference_target_idx").on(table.targetContainerId)
    ]
);

/**
 * **What `container.rev` cannot say: that a container is gone** (ADR 0103).
 *
 * A feed over a table can only report rows that are in it. A hard-deleted container is not, so
 * "everything since watermark N" could never mention it, and for one release the copy compensated by
 * walking the whole instance once a day — which is O(n) forever, on an instance whose whole premise is
 * that most containers are kept indefinitely and never touched again.
 *
 * This is that one missing fact, written down on the same clock. A reader asks one question against
 * one number and learns both what changed and what went, so nothing has to be rediscovered by
 * enumeration.
 *
 * ### Two columns, and why not three
 *
 * **Kept forever**, so every byte is a byte per deletion for the life of the instance. `rev` is the
 * primary key because it is unique by construction and the index it needs is the index it is read by;
 * a separate `id` would be sixteen bytes to say nothing. There is no timestamp: `rev` already orders
 * these against every other change, and a date would be a second, worse clock. There is no title,
 * type or parent — a tombstone that carried them would be a copy of the row it is replacing, and the
 * reader already holds all of that; all it needs is permission to forget it.
 *
 * **No foreign key on `container_id`.** The container is gone; that is the entire content of the
 * statement. A reference would be unsatisfiable by definition.
 *
 * ### What is not in here
 *
 * A share being revoked also takes a subtree out of somebody's view, and it is deliberately *not*
 * recorded here: it is not a removal, it is a change of who may see something, and the reader learns
 * it by comparing `/api/containers/shares` against what it holds — one request, and no row per person
 * per revocation for ever. ADR 0103 has the reasoning and the one case neither mechanism covers.
 */
export const containerRemovals = pgTable(
    "container_removal",
    {
        /**
         * Drawn from `note_change_seq`, like `container.rev` — the `nextval` default is in the
         * hand-written tail of `drizzle/0000_init.sql`, because drizzle-kit does not model a sequence.
         */
        rev: bigint("rev", { mode: "number" }).primaryKey().notNull().default(0),
        containerId: uuid("container_id").notNull(),
        /**
         * **Not a second clock, and not for reading back.** `rev` orders these; this exists so the
         * feed can tell a *settled* removal from one whose transaction may still be in flight, which
         * is the whole of what stops a watermark stepping over a removal nobody will mention again
         * (ADR 0103). `container.updated_at` and `crdt_update.created_at` do the same job for the
         * other two sides; this table needed one of its own because the row it speaks for is gone.
         */
        createdAt: writtenAt
    },
    (table) => [
        // Not for the feed — that reads by `rev`, which is the primary key — but for the writer, which
        // asks whether it has already buried this id before adding a second stone.
        index("container_removal_container_idx").on(table.containerId)
    ]
);

export const aclGrants = pgTable(
    "acl_grant",
    {
        id: uuid("id").primaryKey(),
        containerId: uuid("container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        subjectType: subjectType("subject_type").notNull(),
        subjectId: uuid("subject_id").notNull(),
        level: permissionLevel("level").notNull(),
        createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
        createdAt
    },
    (table) => [
        uniqueIndex("acl_grant_unique").on(table.containerId, table.subjectType, table.subjectId),
        index("acl_grant_subject_idx").on(table.subjectType, table.subjectId)
    ]
);

// --- CRDT storage ------------------------------------------------------------------------------------

/**
 * Append-only update log. `seq` is global rather than per-container so that a reader can ask for
 * "everything after this watermark" with one index scan; per-container ordering falls out of it.
 */
export const crdtUpdates = pgTable(
    "crdt_update",
    {
        seq: bigserial("seq", { mode: "bigint" }).primaryKey(),
        containerId: uuid("container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        docKind: crdtDocKind("doc_kind").notNull().default("content"),
        /** Loro peer id of whoever produced the update, for debugging and for echo suppression. */
        peer: text("peer"),
        payload: bytea("payload").notNull(),
        createdAt: writtenAt
    },
    (table) => [index("crdt_update_doc_seq_idx").on(table.containerId, table.docKind, table.seq)]
);

export const crdtSnapshots = pgTable(
    "crdt_snapshot",
    {
        id: uuid("id").primaryKey(),
        containerId: uuid("container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        docKind: crdtDocKind("doc_kind").notNull().default("content"),
        payload: bytea("payload").notNull(),
        /** Encoded Loro version vector this snapshot represents. */
        version: bytea("version").notNull(),
        /** Highest `crdt_update.seq` folded into this snapshot; everything above it still replays. */
        throughSeq: bigint("through_seq", { mode: "bigint" }).notNull(),
        createdAt: writtenAt
    },
    (table) => [
        index("crdt_snapshot_doc_idx").on(table.containerId, table.docKind, table.createdAt),
        // The change feed unions `through_seq > $watermark` into its document scan on every catch-up
        // (`containers/changes.ts`); without this that is a sequential scan of every snapshot.
        index("crdt_snapshot_through_seq_idx").on(table.throughSeq)
    ]
);

// --- blobs -------------------------------------------------------------------------------------------

export const blobs = pgTable(
    "blob",
    {
        id: uuid("id").primaryKey(),
        /** Content address. Dedup is free, and two uploads of the same file cost one object. */
        sha256: text("sha256").notNull(),
        size: bigint("size", { mode: "number" }).notNull(),
        contentType: text("content_type").notNull(),
        /**
         * Key of the object in the bucket. Derived from the digest, so the same bytes uploaded twice
         * are the same object — but stored rather than recomputed, because a future layout change
         * (sharded prefixes, a second bucket) must not orphan everything uploaded before it.
         */
        storageKey: text("storage_key").notNull(),
        /**
         * `pending` until the bytes are in the bucket *and* the platform has verified their digest.
         * Nothing may be served, deduplicated against or indexed before then: the digest is asserted
         * by the uploader, and an unverified assertion is how one account poisons another's file.
         */
        status: blobStatus("status").notNull().default("pending"),
        /**
         * How the stored object is encoded (ADR 0005). `identity` is the file itself; `zstd` means the
         * object under {@link blobs.storageKey} is a zstd frame and every reader has to say so.
         *
         * Not a guess a reader may make from the bytes: the digest, the size and the quota all speak
         * about the *file*, and only this column says what is actually in the bucket.
         */
        encoding: text("encoding").notNull().default("identity"),
        /**
         * What the object occupies, when that is not `size`.
         *
         * Null means "the same as `size`", which is what every row said before compaction existed and
         * what an uncompressed row goes on saying. `size` stays the length of the file — it is what
         * the quota charges, what the storage page shows and what a download declares — so the two
         * are different questions and get different columns.
         */
        storedSize: bigint("stored_size", { mode: "number" }),
        /**
         * When compaction last considered this blob, whatever it decided.
         *
         * Set on the way past even when nothing was compressed, because "tried and it was not worth
         * it" and "not tried yet" have to be different states: without it the sweep would re-read and
         * re-compress every incompressible object on the instance, for ever, and find out the same
         * thing each time.
         */
        compactedAt: timestamp("compacted_at", { withTimezone: true }),
        /**
         * The key a compaction replaced, still in the bucket until the collector gets to it.
         *
         * Compaction writes the compressed form under a **new** key and repoints the row, rather than
         * overwriting in place, so that a reader holding the old row reads the object that row
         * describes. That leaves the old object behind; this is where it is remembered until the
         * grace period is up. See `BlobService.collectOrphans`.
         */
        supersededKey: text("superseded_key"),
        /**
         * `unsafe` for anything ingested from mail or chat: it is not auto-previewed until a human
         * says otherwise. A RocketChat account set to trust its files (`trustFiles`,
         * the default) is that human saying so in advance, for the whole server.
         */
        safety: blobSafety("safety").notNull().default("safe"),
        /** Incremented per referencing container; the orphan GC deletes objects that reach zero. */
        refcount: integer("refcount").notNull().default(0),
        /**
         * The text projection of the bytes — PDF text, OCR output — kept on the blob rather than on
         * the container so that the same file referenced from ten places is extracted once.
         */
        extractionStatus: blobExtractionStatus("extraction_status").notNull().default("pending"),
        extractedText: text("extracted_text"),
        uploadedBy: uuid("uploaded_by").references(() => users.id, { onDelete: "set null" }),
        createdAt,
        updatedAt
    },
    (table) => [
        uniqueIndex("blob_sha256_unique").on(table.sha256),
        index("blob_refcount_idx").on(table.refcount),
        index("blob_status_idx").on(table.status),
        /*
         * The two queues compaction reads, both partial so that they hold only what is outstanding.
         * A finished instance has an empty `blob_compaction_idx` and an empty `blob_superseded_idx`,
         * which is what keeps an hourly sweep over a million blobs free rather than merely cheap.
         */
        index("blob_compaction_idx")
            .on(table.id)
            .where(sql`${table.compactedAt} is null`),
        index("blob_superseded_idx")
            .on(table.updatedAt)
            .where(sql`${table.supersededKey} is not null`)
    ]
);

/**
 * Which containers hold which blobs. The refcount on `blob` is this table's cardinality, maintained in
 * the same transaction: the count is what the orphan collector reads, and recounting rows for every
 * candidate object would make the sweep quadratic in the number of attachments.
 *
 * `role` distinguishes a file container's own bytes from, later, a mail's attachments and a thumbnail
 * derived from either — one container may reference several blobs and mean different things by them.
 */
export const blobReferences = pgTable(
    "blob_reference",
    {
        id: uuid("id").primaryKey(),
        blobId: uuid("blob_id")
            .notNull()
            .references(() => blobs.id, { onDelete: "cascade" }),
        containerId: uuid("container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        role: text("role").notNull().default("content"),
        /**
         * Whether the bytes behind this reference have been verified for *this* container.
         *
         * A reference is written when the upload ticket is issued, so the role survives the PUT that
         * carries only a container id — but at that moment it is a claim, not a fact. Only
         * `BlobService.receiveUpload` promotes it, and only after the bytes have been hashed (a new
         * object) or compared byte for byte against the stored one (a digest the instance already
         * had). Everything that reads bytes filters on this, which is what stops a ticket from being
         * a way to reach a file the requester never possessed.
         *
         * Defaults true because every row that existed before this column did was a verified one.
         */
        verified: boolean("verified").notNull().default(true),
        createdAt
    },
    (table) => [
        uniqueIndex("blob_reference_unique").on(table.blobId, table.containerId, table.role),
        index("blob_reference_container_idx").on(table.containerId)
    ]
);

/**
 * **A second name for a blob, chosen by a client before it could ask** (ADR 0227).
 *
 * The desktop and Android apps take a file with no server: the bytes are kept on the machine, a blob
 * id is decided there and written into whatever points at the file, and the upload is queued. Its
 * ticket names that id (`CreateUploadRequest.id`), and for bytes this instance has never seen the row
 * is simply created under it. For bytes it already holds — somebody uploaded the same photo last
 * week — the row exists under another id, `sha256` is unique, and the name the client has already
 * handed out cannot be taken back: it is in a container's config, in a drawing's document, in a queued
 * send. So it becomes an alias of the row that holds the bytes, resolved at every door
 * `BlobService` has, and an id once handed out names the file for ever.
 *
 * An alias grants nothing. Reading through it still needs a verified reference for the container the
 * caller names, which only the bytes themselves can earn.
 */
export const blobAliases = pgTable(
    "blob_alias",
    {
        id: uuid("id").primaryKey(),
        blobId: uuid("blob_id")
            .notNull()
            .references(() => blobs.id, { onDelete: "cascade" }),
        createdAt
    },
    (table) => [index("blob_alias_blob_idx").on(table.blobId)]
);

// --- storage accounting (ADR 0163)-------------------------------------------------------------------

/**
 * **What an account costs, by container type** — the numbers under Settings → Storage.
 *
 * One row per owner, type and trashed-or-not, holding how many containers that is, the bytes of
 * their CRDT documents (updates and snapshots, content and tree) and the bytes of the files they
 * reference. Asking this of the base tables is a sum over every update row an account has ever kept,
 * which is O(account) on a page somebody opens to find out whether their account is large.
 *
 * **Not written by application code.** Triggers on `container`, `crdt_update`, `crdt_snapshot` and
 * `blob_reference` append to {@link storageUsageDeltas}, and `StorageService.fold` adds those into
 * this table. The triggers live in the hand-written tail of `drizzle/0002_storage_usage.sql`, for the
 * reason the `rev` trigger does: far more places write those four tables than would remember to.
 *
 * **File bytes are counted per reference.** One PDF attached to two containers is two attachments
 * here and one object in the bucket. That is the right attribution for a breakdown by type, and it
 * over-states the bucket, so the route answers the deduplicated figure beside it.
 */
export const storageUsage = pgTable(
    "storage_usage",
    {
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        type: text("type").notNull(),
        /** In the trash: still stored, and gone for good only when the sweep purges it. */
        trashed: boolean("trashed").notNull(),
        containers: bigint("containers", { mode: "number" }).notNull().default(0),
        documentBytes: bigint("document_bytes", { mode: "number" }).notNull().default(0),
        fileBytes: bigint("file_bytes", { mode: "number" }).notNull().default(0),
        updatedAt
    },
    (table) => [primaryKey({ name: "storage_usage_pk", columns: [table.userId, table.type, table.trashed] })]
);

/**
 * The triggers' side of {@link storageUsage}: signed changes, appended and never updated.
 *
 * **A log rather than an increment**, because an increment is a row lock. Every keystroke of every
 * document an account owns would take the lock on that account's one row, and any transaction that
 * trashes a folder would hold it until it commits — so a person's typing would queue behind their
 * own tidying, and two transactions moving containers between two owners in opposite directions
 * could deadlock. Appending takes no lock anybody else wants. A reader adds the pending rows to the
 * folded ones, so the answer is exact whether or not a fold has run.
 *
 * No foreign key, for the same reason there is no lock: this is on the write path of every document.
 */
export const storageUsageDeltas = pgTable(
    "storage_usage_delta",
    {
        id: bigserial("id", { mode: "number" }).primaryKey(),
        userId: uuid("user_id").notNull(),
        type: text("type").notNull(),
        trashed: boolean("trashed").notNull(),
        containers: bigint("containers", { mode: "number" }).notNull().default(0),
        documentBytes: bigint("document_bytes", { mode: "number" }).notNull().default(0),
        fileBytes: bigint("file_bytes", { mode: "number" }).notNull().default(0)
    },
    (table) => [index("storage_usage_delta_user_idx").on(table.userId)]
);

/**
 * When each account was last counted from scratch, which is how the triggers' one blind spot heals.
 *
 * Under `read committed` a document edit and a move of the same container can commit side by side,
 * and neither sees the other: the edit books its bytes to the owner it read, the move carries the
 * total it read to the new owner, and the edit's bytes stay behind where the container used to be.
 * Locking the container row from the document write path would close that and put every keystroke
 * behind every rename. A recount on a slow rotation closes it instead, and also covers anything that
 * writes those tables with triggers switched off — a restore run as a replica, a `truncate`.
 */
export const storageRecounts = pgTable("storage_recount", {
    userId: uuid("user_id")
        .primaryKey()
        .references(() => users.id, { onDelete: "cascade" }),
    recountedAt: timestamp("recounted_at", { withTimezone: true }).notNull().defaultNow()
});

// --- search ------------------------------------------------------------------------------------------

/**
 * One row per indexable container. Maintained by a background job when a CRDT settles,
 * when a container is renamed, and when a blob's text extraction finishes.
 *
 * The vector is a generated column: a stored `tsvector` that Postgres recomputes whenever `title` or
 * `body` changes, so no code path can write text and forget to reindex it. The configuration is
 * `simple` — no stemming, no stop words — because the corpus is mixed German and English and a
 * stemmer for the wrong language mangles more than it helps. `websearch_to_tsquery` must be called
 * with the same configuration; {@link searchTextConfig} is the one place that says which.
 */
export const searchDocuments = pgTable(
    "search_document",
    {
        containerId: uuid("container_id")
            .primaryKey()
            .references(() => containers.id, { onDelete: "cascade" }),
        /** Denormalised from `container` so a subtree filter is a join-free comparison. */
        rootId: uuid("root_id").notNull(),
        type: text("type").notNull(),
        title: text("title").notNull().default(""),
        body: text("body").notNull().default(""),
        /**
         * The names of the folders above it, root first — so a note in a folder called Test is found
         * by `test note`. Kept by `SearchService` (`refreshPathsSql`): a rename or a move rewrites the
         * paths of everything beneath the container that changed.
         */
        path: text("path").notNull().default(""),
        // From `@note/search-sql`, because the desktop app's PGlite index generates the same column
        // and a different weighting there would rank the same containers differently offline.
        tsv: tsvector("tsv").generatedAlwaysAs(sql.raw(searchVectorSql())),
        /**
         * The container's own `updated_at` at index time — **the sweep's column, and only the
         * sweep's** (see {@link SearchService.sweep}). A row older than its container is a row to
         * reindex, and that comparison is the one thing this is for.
         */
        updatedAt,
        /**
         * The dates the reader is shown and filters by: `coalesce(container.source_*, container.*)`,
         * resolved once at index time rather than per query (ADR 0184).
         *
         * Stored rather than coalesced in the `where`, because these carry every date filter and the
         * wordless ranking, and an expression index is one more thing that has to be written the same
         * way in two databases — this index is generated for the desktop copy's PGlite as well
         * (ADR 0041), and a query there that missed the index would scan the whole copy on somebody's
         * laptop.
         */
        shownCreatedAt: timestamp("shown_created_at", { withTimezone: true }).notNull().defaultNow(),
        shownUpdatedAt: timestamp("shown_updated_at", { withTimezone: true }).notNull().defaultNow()
    },
    (table) => [
        index("search_document_tsv_idx").using("gin", table.tsv),
        /**
         * Trigrams over the title, for `word_similarity` — a search that found nothing exactly gets
         * one look at what the reader might have meant (ADR 0066).
         *
         * The title only. A trigram index over every body in the instance would be a large index over
         * text nobody is correcting the spelling of. `pg_trgm` is created by the same migration, and
         * is trusted in Postgres 13 and later, so the database owner can create it without being a
         * superuser — see the hand-written **head** of `drizzle/0000_init.sql`, which creates it,
         * and which has to be re-added whenever that baseline is regenerated because drizzle-kit
         * models neither an extension nor an operator class. The tail carrying the two `COLLATE "C"`
         * statements is there for the same reason.
         */
        index("search_document_title_trgm_idx").using("gin", sql`${table.title} gin_trgm_ops`),
        index("search_document_type_idx").on(table.type),
        index("search_document_root_idx").on(table.rootId),
        index("search_document_updated_idx").on(table.updatedAt),
        // What the date filters and the wordless ranking actually read. The column above is not one
        // of these on purpose: no query a person can ask touches it.
        index("search_document_shown_updated_idx").on(table.shownUpdatedAt),
        index("search_document_shown_created_idx").on(table.shownCreatedAt)
    ]
);

/**
 * The text search configuration the generated column above is built with. Queries must match it.
 *
 * Re-exported rather than declared: it is shared with the desktop app's index (ADR 0041), and two
 * databases answering the same question must name the same configuration.
 */
export { searchTextConfig } from "@note/search-sql";

// --- exports -----------------------------------------------------------------------------------------

/**
 * A queued render. The row is the job's public face — the client polls it, and a
 * workflow that exports a document reads it — while the queue entry itself lives in Redis and is
 * disposable. A render that finishes writes a blob and points at it here.
 */
export const exportJobs = pgTable(
    "export_job",
    {
        id: uuid("id").primaryKey(),
        containerId: uuid("container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        /**
         * Whose permissions the render runs with. Never null in practice; `set null` only so deleting
         * an account does not delete the audit of what it exported.
         */
        requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
        /**
         * What was asked for, as a MIME type. A picture the render service makes, or a format the
         * container type answers for itself — the platform does not distinguish, because only the
         * type's own bundle knows which of the two any given MIME type is.
         */
        mimeType: text("mime_type").notNull(),
        status: exportJobStatus("status").notNull().default("queued"),
        blobId: uuid("blob_id").references(() => blobs.id, { onDelete: "set null" }),
        /** Operator-facing failure text. Never a stack trace, and never anything the renderer read. */
        error: text("error"),
        createdAt,
        updatedAt,
        finishedAt: timestamp("finished_at", { withTimezone: true })
    },
    (table) => [
        index("export_job_container_idx").on(table.containerId),
        index("export_job_status_idx").on(table.status)
    ]
);

// --- the shell: view groups and notifications --------------------------------------------------------

/**
 * One workspace of the side rail: a name, an icon, and the pane/tab tree the
 * layout engine renders. Per user, because a layout is a way of working rather than a property of the
 * containers in it — two people opening the same directory see their own arrangements.
 *
 * The layout is `jsonb` and is validated by `layoutSchema` before it is written. It is deliberately
 * *not* normalised into pane and tab tables: nothing ever queries a pane, the whole document is read
 * and written at once, and a split would otherwise be three statements instead of one column.
 */
export const viewGroups = pgTable(
    "view_group",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        name: text("name").notNull().default(""),
        /** A lucide icon name, resolved by the shell exactly as a container's icon is. */
        icon: text("icon"),
        /** A palette name, resolved per theme by the shell. See `container.color`. */
        color: text("color"),
        /** Pinned is a "saved layout": it survives being closed. */
        pinned: boolean("pinned").notNull().default(false),
        /** Whether the rail lists it among the open groups. */
        open: boolean("open").notNull().default(true),
        /** Fractional index ordering the rail, same scheme — and same `COLLATE "C"` — as `container`. */
        sortKey: text("sort_key").notNull(),
        /** The folder this group is filed under in the rail. The name is the identity; see the DTO. */
        folder: text("folder"),
        layout: jsonb("layout").notNull(),
        /** Which group a fresh tab restores. Stamped when the client says it activated one. */
        lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull().defaultNow(),
        createdAt,
        updatedAt
    },
    (table) => [index("view_group_user_sort_idx").on(table.userId, table.sortKey)]
);

/**
 * A notification. Emitted by a plugin through the platform, persisted here, fanned out
 * over the `notify` channel.
 *
 * Dedup is the unique index below: an emitter that syncs a mailbox every minute passes the same
 * `dedupe_key`, and the second emission updates the first row — bumping `count`, refreshing the text
 * and clearing `read_at` — instead of adding a line to a list nobody will then read. A key is opt-in,
 * because "you have three new messages" and "three separate things happened" are both legitimate and
 * only the emitter knows which one it means.
 */
export const notifications = pgTable(
    "notification",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        /**
         * `workflow:<id>` — the workflow that sent it (ADR 0053). With `kind`, the key a mute rule
         * matches. Rows from before that say `shell` or a plugin id; nothing emits under either now.
         */
        source: text("source").notNull(),
        kind: text("kind").notNull(),
        /**
         * What it is about. The permission on *this* is what the emitter had to satisfy, and deleting
         * the container takes the notification with it — a row pointing at something the user can no
         * longer open is noise at best and a title leak at worst.
         */
        containerId: uuid("container_id").references(() => containers.id, { onDelete: "cascade" }),
        title: text("title").notNull(),
        body: text("body"),
        /**
         * The glyph and its colour, as the emitter asked for them (ADR 0053). A lucide name and one
         * of the eight palette names — the same pair a container carries, and stored the same way:
         * names rather than markup or hex, so both stay resolvable per theme and neither can put
         * anything into the DOM.
         *
         * Null in both means "unspecified", not "none": the shell picks a glyph from the kind and
         * draws it in the ordinary foreground colour. There is no way to say "no icon at all",
         * because a row with an empty box where every other row has a mark is worse than either.
         */
        icon: text("icon"),
        color: text("color"),
        /**
         * Read as soon as the person has what it is about on screen. The workflow's notify step
         * decides, per step: a new chat message is read by opening the room it is in, a calendar
         * reminder is not read by glancing at the calendar. The shell does the marking.
         */
        readWhenOpened: boolean("read_when_opened").notNull().default(false),
        actions: jsonb("actions").notNull().default([]),
        dedupeKey: text("dedupe_key"),
        count: integer("count").notNull().default(1),
        readAt: timestamp("read_at", { withTimezone: true }),
        createdAt,
        updatedAt
    },
    (table) => [
        uniqueIndex("notification_dedupe_unique")
            .on(table.userId, table.source, table.kind, table.dedupeKey)
            .where(sql`dedupe_key is not null`),
        // The centre lists one user's notifications newest first; the badge counts the unread ones.
        index("notification_user_created_idx").on(table.userId, table.createdAt),
        // A destroying delete asks who holds a notification about its rows, and the cascade then
        // deletes them: both by container, which was a scan of every notification (2026-12-14).
        index("notification_container_idx").on(table.containerId),
        index("notification_user_unread_idx")
            .on(table.userId)
            .where(sql`read_at is null`)
    ]
);

/**
 * Per-source, per-kind mute. A source is one workflow (ADR 0053), and `kind = '*'` mutes
 * everything it sends — the switch the settings dialog offers.
 *
 * A muted emission is dropped rather than stored-and-hidden: the emitter is told it was accepted, and
 * nothing accumulates for a user who has said they do not want it.
 */
export const notificationMutes = pgTable(
    "notification_mute",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        source: text("source").notNull(),
        kind: text("kind").notNull().default("*"),
        createdAt
    },
    (table) => [uniqueIndex("notification_mute_unique").on(table.userId, table.source, table.kind)]
);

/**
 * The key an account's pushed notifications are sealed with (ADR 0211). One per account, made the
 * first time a device of that account registers, and itself sealed by the platform's `SecretBox`
 * under `push-key:<user id>` — it has to be produced again for every device that registers, so it is
 * encrypted rather than hashed, like every other secret the platform must hand back out.
 */
export const pushKeys = pgTable("push_key", {
    userId: uuid("user_id")
        .primaryKey()
        .references(() => users.id, { onDelete: "cascade" }),
    /** Travels with every push, so a device holding a different key knows it before it tries. */
    keyId: text("key_id").notNull(),
    nonce: bytea("nonce").notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    createdAt
});

/**
 * A device a notification is pushed to (ADR 0211): an FCM registration token and whose it is.
 *
 * The token is unique across accounts. A phone that signs in as somebody else registers the same
 * token again, and the row moves — a token belongs to an installation, and an installation shows the
 * notifications of whoever is signed in on it, never of whoever was.
 *
 * And it lives as long as the session it was registered on (security review 2026-12-14, M8): the row
 * carries that session's family, the row goes wherever the family is revoked, and a family no longer
 * live is never pushed to.
 */
export const pushDevices = pgTable(
    "push_device",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        platform: text("platform").notNull(),
        token: text("token").notNull(),
        label: text("label").notNull().default(""),
        /**
         * The session family the device registered on, from its access token. Null only on a row
         * registered before migration 0017, which every launch's registration binds; until then it is
         * deleted whenever any family of its account is revoked, since nothing says which one it was.
         */
        familyId: uuid("family_id"),
        createdAt,
        lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow()
    },
    (table) => [
        uniqueIndex("push_device_token_unique").on(table.token),
        index("push_device_user").on(table.userId),
        index("push_device_family").on(table.familyId)
    ]
);

export type PushDeviceRow = typeof pushDevices.$inferSelect;

// --- plugins -----------------------------------------------------------------------------------------

/**
 * The plugin registry. A plugin is identified by a URL, but keyed by the reverse-DNS id
 * its manifest claims: the URL is where it currently lives and may change, the id is what containers
 * were created by and must not.
 */
export const plugins = pgTable(
    "plugin",
    {
        /** The manifest's `id`. Text, not a UUID — the plugin chooses it and the platform records it. */
        id: text("id").primaryKey(),
        /** Base URL the manifest was fetched from, without a trailing slash. */
        url: text("url").notNull(),
        version: text("version").notNull(),
        /**
         * The whole validated manifest, so nothing needs re-fetching to answer a question about it.
         *
         * `json`, not `jsonb`, and that is the one interesting thing about this column. `jsonb`
         * normalises: it drops key order and stores keys shortest-first. A manifest carries JSON
         * Schemas — for plugin settings, and since ADR 0010 for a container type's configuration —
         * and a form generated from one is drawn in the order its properties are declared. Through
         * `jsonb`, a mail account asked for its host, its port, how many messages to mirror, and only
         * then for the address and password, because those key names happen to be longer.
         *
         * Nothing queries inside this column, so `jsonb`'s indexing bought nothing to trade away.
         */
        manifest: json("manifest").notNull(),
        /** A disabled plugin serves no assets, contributes no container types and cannot authenticate. */
        enabled: boolean("enabled").notNull().default(true),
        settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
        /** SHA-256 of the service token. Null until one is issued; the token is shown once. */
        serviceTokenHash: text("service_token_hash"),
        /**
         * The same token, **encrypted rather than hashed**, so the platform can present it when it
         * calls the service (ADR 0010's RPC proxy). The hash above is still what inbound requests are
         * verified against; this exists only because the call goes both ways now, and the two ends
         * have exactly one credential in common.
         *
         * The tradeoff is real and deliberate: a token the platform can produce is a token an attacker
         * with the database *and* the key can produce. It buys mutual authentication without a second
         * credential to distribute, and the blast radius is one plugin's own API surface.
         */
        serviceTokenNonce: bytea("service_token_nonce"),
        serviceTokenCipher: bytea("service_token_cipher"),
        /**
         * When the service token stops being accepted. Null means never, which is what every token
         * issued before `PLUGIN_SERVICE_TOKEN_TTL_DAYS` existed is, and what a deployment that leaves
         * that setting at its default keeps getting.
         *
         * It is worth setting, because of how wide this credential is: a service token reaches every
         * container of its declared types, belonging to everybody, with no ACL between it and them.
         * Nothing else in the system is both that broad and permanent.
         */
        serviceTokenExpiresAt: timestamp("service_token_expires_at", { withTimezone: true }),
        /**
         * The publisher's signature of the build installed now (ADR 0233), exactly as `plugin.sig.json`
         * served it, or null for an unsigned plugin. Its key is the one this installation is pinned to:
         * an update must carry the same key and a signature no older, and a signed installation never
         * becomes unsigned again. Kept whole, so it can be checked again, and so the bundle copy knows
         * the SHA-256 every file must have.
         */
        signature: json("signature").$type<{ statement: string; publicKey: string; signature: string }>(),
        createdAt,
        updatedAt
    },
    (table) => [
        // One plugin per origin: installing the same URL under two ids would give the same code two
        // identities, and containers would be split between them.
        uniqueIndex("plugin_url_unique").on(table.url),
        index("plugin_service_token_idx").on(table.serviceTokenHash)
    ]
);

export type PluginRow = typeof plugins.$inferSelect;

// --- the agent's chats -------------------------------------------------------------------------------
//
// A chat's *transcript* is not here. It was `chat` and `chat_message` — the one exception to
// "content lives in a Loro document" — and it is now the container's own `chat@1` document, written
// by `ChatService` through `CrdtService.mutate` and read by `container-model/chat-document.ts`.
//
// What stays is what was never content: a turn in flight, and the record of what somebody consented
// to. A `chat_turn` is to a chat what `workflow_run` is to a workflow, and nobody has ever called
// that an exception either. Each keys off the chat *container*, because that is all a chat is now.

// `chat_role`, `agent_mode` and `chat_node_status` were Postgres enums until the transcript became a
// document. All three described a *message*, so all three left with `chat_message`: the role, the
// status and the mode are fields of `chat@1` now, validated by the protocol's zod schemas on the way
// out of the document rather than by the column on the way into a row.
//
// `chat_turn_state` below is a different enum with overlapping values and stays, because a turn is
// still a row.

/**
 * A plugin's settings **for one user**, beside `plugin.settings`, which is the installation's.
 *
 * Its own table rather than a key in `user.settings`, for one concrete reason: uninstalling a plugin
 * has to take its settings with it, which the cascade below does for free and a blob on the user row
 * leaves orphaned forever. It also keeps a page that mounts no plugins from reading every plugin's
 * settings on its way to knowing who is signed in.
 */
export const pluginUserSettings = pgTable(
    "plugin_user_setting",
    {
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        pluginId: text("plugin_id")
            .notNull()
            .references(() => plugins.id, { onDelete: "cascade" }),
        settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
        createdAt,
        updatedAt
    },
    (table) => [primaryKey({ columns: [table.userId, table.pluginId] })]
);

/**
 * "Approve, and stop asking about this in this conversation" (ADR 0035).
 *
 * Keyed by chat and operation, and written **only for `write`**. A `confirm` operation has no such
 * button — that is the whole difference between the two classes, and a grant that could reach one
 * would erase it in a click.
 *
 * Per chat because a conversation is the unit a person is paying attention to: they are watching this
 * one, they have seen three of these go past, and they are saying "yes, for this". A grant that
 * outlived the chat would be a preference nobody remembers setting, found later by its consequences.
 */
export const agentGrants = pgTable(
    "agent_grant",
    {
        chatId: uuid("chat_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        /** The operation's name, as the registry knows it — `move_container`, `run_action`. */
        tool: text("tool").notNull(),
        /**
         * Who said so, and whose turns it answers for. A chat can be shared, and a grant one person
         * gave waved the same operation in everybody's turns; it is per person since the security
         * review of 2026-12-14 (M13), which is why this is in the key.
         */
        grantedBy: uuid("granted_by")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        createdAt
    },
    (table) => [primaryKey({ name: "agent_grant_pk", columns: [table.chatId, table.grantedBy, table.tool] })]
);

/**
 * What the assistant has made in this conversation, with the person's consent (ADR 0035).
 *
 * ADR 0035's `own` set, durable and per **chat** rather than per turn. It was a column on the turn,
 * and the turn is deleted when it settles — so "the folder you just told me to make" was a fact the
 * next message no longer knew, and the same person was asked again to put a page in the folder they
 * had approved thirty seconds earlier.
 *
 * It is a consent record, not a provenance one. A row is written when a call that *makes* a
 * container ran — which in ask mode means the person approved it, and in auto mode means they chose
 * a mode in which that is not asked about. What it buys is stated in one place, `runtime.ts`'s gate:
 * a `write` whose every container argument is in here does not ask again.
 *
 * Both foreign keys cascade. A conversation that is deleted takes its consents with it, and so does
 * a container — a row for something that is gone would wave through a future container that happened
 * to be given the same id, which is not a thing that happens with UUIDs but is the wrong direction
 * for the mistake to point.
 */
export const agentOwned = pgTable(
    "agent_owned_container",
    {
        chatId: uuid("chat_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        /**
         * Whose yes it was (security review 2026-12-14 M13). A shared chat is prompted by several
         * people, and what one person's turns made is not something another agreed to fill.
         */
        userId: uuid("user_id")
            .references(() => users.id, { onDelete: "cascade" })
            .notNull(),
        containerId: uuid("container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        createdAt
    },
    (table) => [
        primaryKey({ name: "agent_owned_container_pk", columns: [table.chatId, table.userId, table.containerId] })
    ]
);

export const chatTurnState = pgEnum("chat_turn_state", ["running", "awaiting", "done", "error", "aborted"]);

/**
 * A turn in flight, durably (ADR 0009).
 *
 * The transcript says what a turn *was*; this says what it is in the middle of, and it exists so that
 * a restart costs the round that was running rather than the whole answer. It is written **once per
 * round** — never per token, which is the cost ADR 0009 refused to pay and this does not.
 *
 * A row is deleted when the turn settles. What survives is the `chat_message` the turn was writing
 * all along, so the tables never disagree about history: this one is only ever about the present.
 */
export const chatTurns = pgTable(
    "chat_turn",
    {
        /** The agent node this turn is writing, which is what every event about it is keyed by. */
        id: uuid("id").primaryKey(),
        chatId: uuid("chat_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        state: chatTurnState("state").notNull().default("running"),
        /** The prompt's node, which the answer hangs from. */
        userNodeId: uuid("user_node_id").notNull(),
        parentId: uuid("parent_id"),
        model: text("model").notNull(),
        /** Which round the loop is on. Bounded by the runtime's `maxRounds`. */
        round: integer("round").notNull().default(0),
        /**
         * How many times this turn has been picked up. A turn that dies mid-round is redelivered by
         * the queue; one that keeps dying is a crash loop, and the third attempt settles it as an
         * error instead of feeding a worker to it for ever.
         */
        attempts: integer("attempts").notNull().default(0),
        /** The provider-shaped conversation so far — the one thing a resumed turn cannot rebuild. */
        messages: jsonb("messages").$type<unknown[]>().notNull().default([]),
        /** The timeline as the client has been shown it (`ChatStep[]`), so a resume does not repeat it. */
        steps: jsonb("steps").$type<unknown[]>().notNull().default([]),
        answer: text("answer").notNull().default(""),
        /** ADR 0035's `own`: what this turn has made, so tidying its own output stays ordinary. */
        created: jsonb("created").$type<string[]>().notNull().default([]),
        /** ADR 0035's pull budget, spent across the whole turn rather than reset by a park. */
        pullsSpent: integer("pulls_spent").notNull().default(0),
        /** The approval this turn is parked on, when it is parked on one. */
        awaitingApprovalId: uuid("awaiting_approval_id"),
        /**
         * The two controls, as columns.
         *
         * A turn may be running on an instance the browser that pressed the button is not attached
         * to, so neither can be only an `AbortController`. They are read between rounds; the local
         * controller is the fast path that also stops a stream mid-token.
         */
        cancelled: boolean("cancelled").notNull().default(false),
        finalizing: boolean("finalizing").notNull().default(false),
        /**
         * What the person wrote while the turn was running, not yet read by it (`{ id, text }[]`).
         *
         * A column for the reason the two controls above are: the frame may arrive at an instance that
         * is not carrying the turn. Appended by the socket, taken by the turn at a round boundary, and
         * whatever is still here when the turn settles becomes the next turn (`turns.ts`).
         */
        steering: jsonb("steering").$type<{ id: string; text: string }[]>().notNull().default([]),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
        createdAt,
        updatedAt
    },
    (table) => [
        // One turn per chat (ADR 0009): the concurrency rule that used to be per user. A unique index
        // rather than a check in the hub, because two instances can accept two frames at once.
        uniqueIndex("chat_turn_chat_idx").on(table.chatId),
        index("chat_turn_user_idx").on(table.userId, table.startedAt)
    ]
);

export const approvalState = pgEnum("approval_state", ["pending", "approved", "declined", "expired"]);

/**
 * A question waiting for a person (ADR 0035, made durable by ADR 0009).
 *
 * It was a `Map` of promises, which meant a deploy destroyed every question on every screen — and a
 * question that dies silently is worse than one that was never asked, because somebody is waiting for
 * the answer. As a row it survives the process, it can be listed by an instance that never asked it,
 * and the first answer wins by an UPDATE rather than by which promise resolved first.
 *
 * **Addressed to a person, not to a chat.** `chatId` is null for a workflow, which has no composer to
 * ask in and still has to be able to stop (ADR 0037).
 */
export const agentApprovals = pgTable(
    "agent_approval",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        chatId: uuid("chat_id").references(() => containers.id, { onDelete: "cascade" }),
        /** The operation's name, as the registry knows it. */
        tool: text("tool").notNull(),
        /** `write` or `confirm` — the two classes that can ask. */
        risk: text("risk").notNull(),
        question: text("question").notNull(),
        args: jsonb("args").$type<Record<string, unknown>>().notNull().default({}),
        /** Whether yes also covers what goes inside what this call makes (ADR 0035). */
        grantsContents: boolean("grants_contents").notNull().default(false),
        state: approvalState("state").notNull().default("pending"),
        /** True when the person also said "stop asking about this here" (`write` only). */
        sticky: boolean("sticky").notNull().default(false),
        /**
         * When the question is presumed refused on the asker's behalf. Null for a chat's question,
         * which waits until somebody answers it or the turn is stopped (ADR 0235); a workflow's `ask`
         * still lapses.
         */
        expiresAt: timestamp("expires_at", { withTimezone: true }),
        answeredAt: timestamp("answered_at", { withTimezone: true }),
        createdAt,
        updatedAt
    },
    (table) => [index("agent_approval_user_idx").on(table.userId, table.state)]
);

export type ChatTurnRow = typeof chatTurns.$inferSelect;
export type AgentApprovalRow = typeof agentApprovals.$inferSelect;

export type AgentGrantRow = typeof agentGrants.$inferSelect;
export type AgentOwnedRow = typeof agentOwned.$inferSelect;

export type ContainerRow = typeof containers.$inferSelect;
export type NewContainerRow = typeof containers.$inferInsert;
export type AclGrantRow = typeof aclGrants.$inferSelect;
export type CrdtUpdateRow = typeof crdtUpdates.$inferSelect;
export type CrdtSnapshotRow = typeof crdtSnapshots.$inferSelect;
export type BlobRow = typeof blobs.$inferSelect;
export type BlobReferenceRow = typeof blobReferences.$inferSelect;
export type SearchDocumentRow = typeof searchDocuments.$inferSelect;
export type ExportJobRow = typeof exportJobs.$inferSelect;
export type ViewGroupRow = typeof viewGroups.$inferSelect;
export type NotificationRow = typeof notifications.$inferSelect;
export type NotificationMuteRow = typeof notificationMutes.$inferSelect;

// --- credentials belonging to a configured container (ADR 0010) -------------------------------------

/**
 * A secret held on behalf of a container: the password of the mailbox this `mail-account` mirrors, the
 * personal access token of that RocketChat server.
 *
 * Not `container.config`, which is returned with the container to every browser that may see it, and
 * not the container's CRDT document, which syncs to every browser its owner is signed into. This is
 * the one place in the schema whose values are **encrypted rather than hashed** — a password checked
 * against a hash is a password we never need back, but one we present to IMAP is a password we do.
 *
 * `plugin_id` is recorded so that reading is answerable without a join through the type registry, and
 * so that a plugin replaced by another with the same types cannot silently inherit its credentials.
 */
export const containerSecrets = pgTable(
    "container_secret",
    {
        containerId: uuid("container_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        /** The property name from the type's `configSchema`, e.g. `password`. */
        name: text("name").notNull(),
        pluginId: text("plugin_id").notNull(),
        /** AES-256-GCM. The nonce is per write, never reused, and the tag is appended to the payload. */
        nonce: bytea("nonce").notNull(),
        ciphertext: bytea("ciphertext").notNull(),
        createdAt,
        updatedAt
    },
    (table) => [primaryKey({ columns: [table.containerId, table.name] })]
);

export type ContainerSecretRow = typeof containerSecrets.$inferSelect;

/**
 * What a mutation answered, remembered by the key the caller gave it (ADR 0042).
 *
 * This is what makes "sent exactly once" true rather than hoped for. The desktop app's outbox holds a
 * send that could not go out and retries it whenever there is a network; a retry that arrives after
 * the first one succeeded — because the answer was lost on the way back, which is exactly what a
 * flaky connection does — would otherwise send the mail a second time. With the key, the second call
 * is answered from here and nothing leaves the building twice.
 *
 * Keyed by **user and key** rather than by key alone: a key is a value a client chose, and one client
 * choosing another's is not something the platform should be able to be confused by.
 *
 * Rows are swept after a week. They exist to cover a retry, and a retry a week late is a decision
 * somebody made rather than a network healing.
 */
export const idempotencyRecords = pgTable(
    "idempotency_record",
    {
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        /** The caller's `Idempotency-Key`. Opaque; the platform never interprets it. */
        key: text("key").notNull(),
        /** Which route it was for, so one key cannot answer for two different requests. */
        route: text("route").notNull(),
        /** The response body, as it was sent the first time. */
        response: jsonb("response").notNull(),
        createdAt
    },
    (table) => [
        primaryKey({ columns: [table.userId, table.key] }),
        index("idempotency_created_idx").on(table.createdAt)
    ]
);

export type IdempotencyRecordRow = typeof idempotencyRecords.$inferSelect;

// --- workflows (ADR 0037) ------------------------------------------------------------

export const workflowRunState = pgEnum("workflow_run_state", ["running", "awaiting", "done", "error", "cancelled"]);

/**
 * A workflow's **subscriptions**, derived from its graph rather than written by anybody.
 *
 * One row per trigger node of an enabled workflow, rebuilt whenever the graph settles — which is what
 * makes "turn the workflow off" and "delete the trigger node" the same act as far as delivery is
 * concerned, with no second thing to keep in step. `CrdtService.onSettled` is the hook; a settle is
 * the moment a document has stopped changing, so a person dragging a trigger node around does not
 * re-derive the table sixty times a second.
 *
 * Indexed by `triggerId` because that is the question delivery asks: a mail arrives, and the platform
 * needs every subscription to `mail.received` in one go, across all users and all workflows.
 */
export const workflowTriggers = pgTable(
    "workflow_trigger",
    {
        /** `(workflowId, nodeId)` is the identity: one trigger node subscribes exactly once. */
        workflowId: uuid("workflow_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        nodeId: text("node_id").notNull(),
        /** `mail.received`, `container.changed`, `schedule`, `workflow.finished`. */
        triggerId: text("trigger_id").notNull(),
        /**
         * Whose authority the run carries: the person who turned the workflow on (`workflow_enabler`),
         * resolved when the subscription is derived — not whoever's edit caused the settle, and no
         * longer the owner (ADR 0112, security review 2026-12-14 H5).
         */
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        /** The trigger node's configuration: which folder, which type, which cron expression. */
        config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
        /**
         * When a `schedule` subscription is next due. Null for every other trigger, which is what the
         * sweeper's index is for: one query finds the due schedules and touches nothing else.
         */
        dueAt: timestamp("due_at", { withTimezone: true }),
        createdAt,
        updatedAt
    },
    (table) => [
        primaryKey({ name: "workflow_trigger_pk", columns: [table.workflowId, table.nodeId] }),
        index("workflow_trigger_id_idx").on(table.triggerId),
        index("workflow_trigger_due_idx").on(table.dueAt)
    ]
);

export type WorkflowTriggerRow = typeof workflowTriggers.$inferSelect;

/**
 * Who turned a workflow on, and therefore whose authority its triggered runs carry (ADR 0112,
 * security review 2026-12-14 H5).
 *
 * Written at the moment a person's update over the sync socket flips the graph's `enabled` to true
 * (`workflows/enablers.ts`, through `CrdtService.watchWrites`), and deleted when anything turns it off
 * or when a write that is not a person's turns it on. No row means no subscriptions: a workflow that
 * is on with nobody recorded runs on no trigger, which is the closed answer. `enabled` itself stays in
 * the graph, so the switch is still one value with one write path; this row is only who wrote it.
 */
export const workflowEnablers = pgTable("workflow_enabler", {
    workflowId: uuid("workflow_id")
        .primaryKey()
        .references(() => containers.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" }),
    /** When they turned it on. */
    enabledAt: timestamp("enabled_at", { withTimezone: true }).notNull().defaultNow()
});

/**
 * One execution (ADR 0037: "runs store inputs, per-node outcomes, operation calls and errors").
 *
 * `outputs` is the whole reason this is a row rather than a promise. A run parks on an `ask` node or
 * a `confirm` operation and lets go of its worker, so the values already on the graph's ports have to
 * survive somewhere until an answer arrives — an hour later, or after a deploy. Resuming is
 * re-reading this row and carrying on from the nodes that have not finished.
 */
export const workflowRuns = pgTable(
    "workflow_run",
    {
        id: uuid("id").primaryKey(),
        workflowId: uuid("workflow_id")
            .notNull()
            .references(() => containers.id, { onDelete: "cascade" }),
        /** Whose authority every operation in this run is exercised with. */
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        state: workflowRunState("state").notNull().default("running"),
        /** `{ id, label, payload }` — what started it. `manual` for the Run button. */
        trigger: jsonb("trigger").$type<Record<string, unknown>>().notNull(),
        /**
         * The graph **as it was when the run started**, so a run that resumes after somebody rewired
         * the canvas finishes the graph it began. A record of what happened has to be a record of
         * what it happened to.
         */
        graph: jsonb("graph").$type<Record<string, unknown>>().notNull(),
        /** `nodeId → { portId → value }` for every node that has produced anything. */
        outputs: jsonb("outputs").$type<Record<string, Record<string, unknown>>>().notNull().default({}),
        /** The approval this run is parked on, when it is parked on one. */
        awaitingApprovalId: uuid("awaiting_approval_id"),
        /**
         * Containers this run made, which is what ADR 0035's `own` means for a workflow.
         *
         * The agent's version is "created in this conversation" and decides whether moving or
         * renaming something is ordinary or worth asking about. A run is the conversation's analogue,
         * and it has to be a column rather than a variable because a run that parks on a person
         * resumes in a different process an hour later — a graph that created a document, asked, and
         * then renamed it must not have forgotten by then that the document is its own.
         */
        created: jsonb("created").$type<string[]>().notNull().default([]),
        /** ADR 0035's pull budget, spent across the whole run rather than reset by a park. */
        pullsSpent: integer("pulls_spent").notNull().default(0),
        error: text("error"),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt,
        updatedAt
    },
    (table) => [
        index("workflow_run_workflow_idx").on(table.workflowId, table.startedAt),
        index("workflow_run_user_idx").on(table.userId, table.startedAt)
    ]
);

export type WorkflowRunRow = typeof workflowRuns.$inferSelect;

/**
 * Per-node observability. A row per node the run touched, including the ones it **skipped** — a graph
 * where the branch went the other way is the most common thing somebody opens a run to understand,
 * and a history that simply omitted those nodes would answer "what happened" with silence.
 */
export const workflowRunNodes = pgTable(
    "workflow_run_node",
    {
        runId: uuid("run_id")
            .notNull()
            .references(() => workflowRuns.id, { onDelete: "cascade" }),
        nodeId: text("node_id").notNull(),
        kind: text("kind").notNull(),
        label: text("label").notNull().default(""),
        state: text("state").notNull().default("pending"),
        /** The operation this node called, and the class it ran at (ADR 0035). Null for the rest. */
        operation: text("operation"),
        risk: text("risk"),
        summary: text("summary").notNull().default(""),
        /**
         * The values this node put on its output ports.
         *
         * `analyze`'s **reasoning is deliberately not here** — ADR 0037 draws the line between record
         * and transcript, and the runner keeps it by never putting reasoning on a port in the first
         * place, so there is nothing here to leak it.
         */
        outputs: jsonb("outputs").$type<Record<string, unknown>>().notNull().default({}),
        error: text("error"),
        startedAt: timestamp("started_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true })
    },
    (table) => [primaryKey({ name: "workflow_run_node_pk", columns: [table.runId, table.nodeId] })]
);

export type WorkflowRunNodeRow = typeof workflowRunNodes.$inferSelect;

/**
 * Occurrences already delivered, so a mirror that re-reports the same mail after a reconnect does not
 * run the graph a second time.
 *
 * Keyed by the trigger and the *emitter's* own key — `dedupeKey` on the delivery — rather than by
 * anything the platform derives, because only the plugin knows what "the same mail" means. Swept by
 * the same job that fires the schedules.
 */
export const workflowTriggerDeliveries = pgTable(
    "workflow_trigger_delivery",
    {
        triggerId: text("trigger_id").notNull(),
        dedupeKey: text("dedupe_key").notNull(),
        createdAt
    },
    (table) => [
        primaryKey({ name: "workflow_trigger_delivery_pk", columns: [table.triggerId, table.dedupeKey] }),
        index("workflow_trigger_delivery_created_idx").on(table.createdAt)
    ]
);

/**
 * What this instance has decided for everybody on it — one row, and the check constraint says so.
 *
 * A **policy** rather than a preference: `user.settings` is what a person chose for themselves and
 * `plugin_user_settings` is what they chose for a plugin, while this binds every account including
 * the administrator who set it. It is a table rather than an environment variable because it is meant
 * to be changed from the settings dialog by somebody who is not holding a shell prompt, and because
 * an instance is a database — a switch that lives in a process's environment is a switch that two
 * instances of the same deployment can disagree about.
 *
 * Columns rather than a `jsonb` blob: there will not be many of these, each one is a decision worth
 * naming in a migration, and a typo in a key is a silent default rather than an error.
 */
/**
 * Personal access tokens (ADR 0100).
 *
 * The token itself is a signed JWT and is never stored — this row is what makes it **revocable**,
 * which a JWT on its own is not. The `jti` claim is this `id`, so verifying costs one indexed read
 * and revoking is a single write that takes effect on the next request.
 *
 * `scopes` is text rather than an enum array: the set is expected to grow, and a new scope should be
 * a line in `packages/protocol/src/tokens.ts` rather than a migration. What guards it is that every
 * scope is checked against a literal list at verification time, so an unrecognised string in this
 * column authorises nothing.
 */
export const apiTokens = pgTable(
    "api_token",
    {
        id: uuid("id").primaryKey(),
        userId: uuid("user_id")
            .notNull()
            .references(() => users.id, { onDelete: "cascade" }),
        name: text("name").notNull(),
        scopes: text("scopes").array().notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        /** Written at most once a minute, so a token in a loop does not become a write per request. */
        lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
        revokedAt: timestamp("revoked_at", { withTimezone: true })
    },
    (table) => [index("api_token_user_idx").on(table.userId), index("api_token_expires_idx").on(table.expiresAt)]
);

export type ApiTokenRow = typeof apiTokens.$inferSelect;

export const releasePlatform = pgEnum("release_platform", ["win-x64", "linux-x64", "mac-x64", "mac-arm64", "android"]);

/**
 * Desktop installers this instance serves (ADR 0101).
 *
 * The bytes are in object storage under `releases/`, addressed by version and platform rather than by
 * content: an installer is asked for by name — `latest.yml` points at it by name — so a
 * content-addressed key would need a second table to map one to the other. The digest is kept anyway,
 * because it is what electron-updater verifies the download against.
 *
 * One row per (version, platform), and uploading the same pair again replaces it. Re-publishing a
 * version after fixing the build is a thing that happens, and the alternative — refusing, or keeping
 * both — makes "which one is 0.1.0" a question with two answers.
 */
export const desktopReleases = pgTable(
    "desktop_release",
    {
        id: uuid("id").primaryKey(),
        version: text("version").notNull(),
        platform: releasePlatform("platform").notNull(),
        /** The artefact's own filename, which is also the key it is fetched by. */
        fileName: text("file_name").notNull(),
        size: integer("size").notNull(),
        /** Base64 SHA-512, matching what electron-builder writes into the channel file. */
        sha512: text("sha512").notNull(),
        contentType: text("content_type").notNull(),
        /** electron-updater's `latest*.yml`, stored verbatim: it is the feed, not a derived view. */
        channelFile: text("channel_file").notNull(),
        nativeContract: integer("native_contract").notNull(),
        notes: text("notes"),
        publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
        publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" })
    },
    (table) => [
        uniqueIndex("desktop_release_version_platform_unique").on(table.version, table.platform),
        index("desktop_release_platform_idx").on(table.platform, table.publishedAt)
    ]
);

export type DesktopReleaseRow = typeof desktopReleases.$inferSelect;

export const instanceSettings = pgTable(
    "instance_settings",
    {
        /** Always 1. There is one instance and it has one set of settings. */
        id: integer("id").primaryKey().default(1),
        /**
         * Whether a mirror may be asked what it has not fetched (ADR 0062).
         *
         * `false` by default, in the column, so an instance that has never opened the settings dialog
         * reaches nobody. The row need not exist for that to hold — the service reads a missing row as
         * the defaults, which is the same answer.
         */
        upstreamSearch: boolean("upstream_search").notNull().default(false),
        updatedAt,
        /** Who last changed it. Kept for the audit trail; `set null` because accounts outlive settings. */
        updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" })
    },
    (table) => [check("instance_settings_singleton", sql`${table.id} = 1`)]
);

export type InstanceSettingsRow = typeof instanceSettings.$inferSelect;
