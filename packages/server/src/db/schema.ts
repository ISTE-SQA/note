import { sql } from "drizzle-orm";
import { boolean, index, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * Milestone 0 schema: identities and sessions only. Containers, ACLs, CRDT storage and blobs arrive
 * in Milestone 1 — see PLAN.md.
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
 * adding OIDC later (D15) is a new row, not a migration of the user table.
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

/** Accounts are created by invitation only (D15); this is the whole of the signup path. */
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

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
export type IdentityRow = typeof identities.$inferSelect;
