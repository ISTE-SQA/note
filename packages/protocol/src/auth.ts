import { z } from "zod";
import { agentModes } from "./agent.js";
import { idSchema } from "./ids.js";

/**
 * Accounts are created by invitation only (Note.md D15). There is no public signup route, so the
 * request shapes here cover login, refresh, invite redemption and the current-user probe.
 *
 * Token model: a short-lived access token in memory (never in storage) plus a rotating refresh token
 * in an httpOnly, SameSite=Strict cookie. The refresh endpoint is the only one that reads the cookie.
 */

export const userRoles = ["admin", "member"] as const;
export type UserRole = (typeof userRoles)[number];

/**
 * The platform's own per-user preferences — not a plugin's (those are scoped per plugin and stored
 * beside the plugin, so that uninstalling it takes them with it).
 *
 * Carried on {@link userSchema} rather than fetched separately: every one of these decides how the
 * shell draws its first frame, and a second round trip would mean a sidebar that visibly corrects
 * itself a moment after it appears.
 */
export const userSettingsSchema = z.object({
    /**
     * Where a chat with no place of its own goes. A pointer rather than a container type: the folder
     * is an ordinary directory, and only this says it is the default.
     */
    defaultChatFolderId: idSchema.nullable().optional(),
    /**
     * Personal overrides for the glyph a container *type* uses, keyed by type name. Kept here rather
     * than in the plugin's manifest because a manifest is replaced wholesale on every upgrade, and
     * because the shell — not the plugin — is what draws these.
     */
    typeIcons: z.record(z.string(), z.string().max(120)).optional(),
    /**
     * What a new conversation's mode is, and what an existing one falls back to (ADR 0035).
     *
     * `ask` when unset, deliberately. Auto mode is a real grant — the assistant can rename, move,
     * copy and fill containers without a word — and a default that hands it out is a default nobody
     * chose. Per chat is where the setting lives; this is only where a chat that has not been told
     * looks.
     */
    defaultAgentMode: z.enum(agentModes).optional(),
    /**
     * The document the assistant keeps what it has been told to remember in (ADR 0050).
     *
     * A pointer, like `defaultChatFolderId`, and for the same reason: the memory is an **ordinary
     * document** in the person's own tree — searchable, editable, deletable — and only this says
     * which one it is. Absent until something is remembered; a pointer that no longer resolves is
     * treated as absent and another document is made.
     */
    memoryContainerId: idSchema.nullable().optional()
});

export type UserSettings = z.infer<typeof userSettingsSchema>;

/** A patch: every key is optional, and `null` on an id clears it. */
export const userSettingsUpdateSchema = userSettingsSchema.refine((value) => Object.keys(value).length > 0, {
    message: "Nothing to update"
});

export type UserSettingsUpdate = z.infer<typeof userSettingsUpdateSchema>;

export const userSchema = z.object({
    id: idSchema,
    email: z.email(),
    displayName: z.string(),
    role: z.enum(userRoles),
    /** Set once the user has confirmed a TOTP secret. Enrolment lives behind the settings dialog. */
    totpEnabled: z.boolean(),
    settings: userSettingsSchema,
    createdAt: z.iso.datetime()
});

export type User = z.infer<typeof userSchema>;

/**
 * An account as an administrator sees it (Note.md D15). The ordinary {@link userSchema} is what a
 * person sees of themselves and deliberately says nothing about whether an account is disabled —
 * that is administrative state, and this is the one shape that carries it.
 */
export const adminUserSchema = userSchema.extend({
    /** When the account was disabled, or null. A disabled account cannot log in and holds no session. */
    disabledAt: z.iso.datetime().nullable()
});

export type AdminUser = z.infer<typeof adminUserSchema>;

/**
 * What an administrator may change about somebody else's account.
 *
 * There is no delete. An account owns containers, and rows that reference it — every container's
 * `owner_id`, every grant's `created_by` — so removing one would either orphan somebody's content or
 * cascade it away. Disabling ends the access, which is the thing that is actually urgent, and leaves
 * the tree standing to be handed on deliberately.
 */
export const adminUserUpdateSchema = z
    .object({
        role: z.enum(userRoles).optional(),
        disabled: z.boolean().optional()
    })
    .refine((value) => value.role !== undefined || value.disabled !== undefined, {
        message: "Nothing to update"
    });

export type AdminUserUpdate = z.infer<typeof adminUserUpdateSchema>;

export const loginRequestSchema = z.object({
    email: z.email(),
    password: z.string().min(1),
    /** Required only when the account has TOTP enabled; the server replies `totp_required` otherwise. */
    totpCode: z
        .string()
        .regex(/^\d{6}$/)
        .optional()
});

export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const authResultSchema = z.object({
    accessToken: z.string(),
    /** Seconds until `accessToken` expires. The client refreshes at 80% of this. */
    expiresIn: z.number().int().positive(),
    user: userSchema
});

export type AuthResult = z.infer<typeof authResultSchema>;

/**
 * Returned with HTTP 401 when credentials were correct but a second factor is still needed. It is a
 * distinct shape rather than an error code so the client can render the TOTP step without guessing.
 */
export const totpRequiredSchema = z.object({
    totpRequired: z.literal(true)
});

export const inviteRedeemRequestSchema = z.object({
    token: z.string().min(16),
    displayName: z.string().min(1).max(200),
    password: z.string().min(12).max(1024)
});

export type InviteRedeemRequest = z.infer<typeof inviteRedeemRequestSchema>;

export const inviteCreateRequestSchema = z.object({
    email: z.email(),
    role: z.enum(userRoles).default("member"),
    /** Hours until the invite expires. */
    ttlHours: z
        .number()
        .int()
        .min(1)
        .max(24 * 30)
        .default(72)
});

export type InviteCreateRequest = z.infer<typeof inviteCreateRequestSchema>;

export const inviteSchema = z.object({
    id: idSchema,
    email: z.email(),
    role: z.enum(userRoles),
    expiresAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
    redeemedAt: z.iso.datetime().nullable(),
    /** Only present in the response to creating the invite — it is never stored in plaintext. */
    token: z.string().optional()
});

export type Invite = z.infer<typeof inviteSchema>;
