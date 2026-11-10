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

/**
 * The name of the cookie the refresh token travels in.
 *
 * Here rather than in the server because the desktop app is a second consumer of it, and one that
 * cannot use a browser's cookie jar: the main process owns the session (ADR 0002), so it reads the
 * `Set-Cookie` headers off the responses it proxies and keeps this one itself. It has to be able to
 * tell it apart from the others — a session response also carries the media cookie (ADR 0005) and
 * the download cookie (ADR 0101), both of them short-lived access tokens with no business outliving
 * the process.
 *
 * It did not, and kept whichever cookie came last: every desktop installation sealed `note_download`
 * where its refresh token belonged, sent an access token to `/api/auth/refresh` on the next launch,
 * and was answered 401. Which read, to the person using it, as being signed out every time the app
 * was closed.
 */
export const refreshCookieName = "note_refresh";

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
    memoryContainerId: idSchema.nullable().optional(),
    /**
     * Containers pinned to the top of the sidebar, in the order they are shown (§6.4).
     *
     * A list of ids and nothing else: a favourite is a *shortcut to* a container, not a copy of one,
     * so it carries no title and no icon — those are the container's, and a favourite that kept its
     * own would go stale the first time somebody renamed the thing it points at. An id that no longer
     * resolves is dropped when the list is read, which is also how a deleted favourite disappears.
     *
     * Bounded, because this is one jsonb column read on every `/api/auth/me`.
     */
    favouriteContainerIds: z.array(idSchema).max(50).optional(),
    /**
     * The IANA time zone the person's shell last reported (`Europe/Berlin`), so the assistant can
     * tell them the date and time where they are rather than where the server is.
     *
     * Written by the shell, not chosen in a dialog: it follows the device. A plain bounded string and
     * not a validated zone, on purpose — this schema also *encodes* every `/api/auth/me` reply, and a
     * zone one runtime's ICU knows and another's does not would turn that into a 500. Whoever reads it
     * checks that it can format in it (`usableTimeZone`).
     */
    timeZone: z.string().min(1).max(64).optional()
});

export type UserSettings = z.infer<typeof userSettingsSchema>;

/** A patch: every key is optional, and `null` on an id clears it. */
export const userSettingsUpdateSchema = userSettingsSchema.refine((value) => Object.keys(value).length > 0, {
    message: "Nothing to update"
});

export type UserSettingsUpdate = z.infer<typeof userSettingsUpdateSchema>;

/**
 * What a person may change about themselves beyond their settings: the name everybody else sees —
 * beside a grant, on a presence dot, in the header of an export. The address is not here; it is how
 * they sign in and how an invitation found them, and changing it is an administrator's business.
 */
export const userProfileUpdateSchema = z.object({
    displayName: z.string().trim().min(1).max(200)
});

export type UserProfileUpdate = z.infer<typeof userProfileUpdateSchema>;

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
 * A person, as everybody else on the instance may see them: a name to put beside a grant and an
 * address to tell two people with the same name apart.
 *
 * Deliberately not {@link userSchema}. Sharing needs a *directory* — you cannot grant somebody
 * something without naming them — but a directory is a disclosure, so it carries the three fields a
 * share needs and none of the ones that are the account's own business: the role, the settings, the
 * TOTP flag and the disabled date all stay behind the administrative route they were always behind.
 */
export const userSummarySchema = z.object({
    id: idSchema,
    displayName: z.string(),
    email: z.email()
});

export type UserSummary = z.infer<typeof userSummarySchema>;

/**
 * Who to offer in the sharing dialog, asked in one of two ways.
 *
 * `q` matches a name or an address, for the picker somebody is typing into. `ids` resolves a list of
 * ids that are already written down — the grants on a container, the owners of what has been shared
 * with this account — because a grant stores a subject id and a person reads a name.
 */
export const userDirectoryQuerySchema = z.object({
    q: z.string().trim().max(200).optional(),
    /** Comma-separated ids. Answered whether or not they match `q`. */
    ids: z.string().max(4000).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25)
});

export type UserDirectoryQuery = z.infer<typeof userDirectoryQuerySchema>;

export const userDirectorySchema = z.object({ items: z.array(userSummarySchema) });

export type UserDirectory = z.infer<typeof userDirectorySchema>;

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

// --- changing your own credentials (Milestone 5's settings dialog, finished in M13) ---------------

/**
 * The minimum a password may be, in one place. Invite redemption and a later change go through the
 * same floor, because an account whose first password was checked and whose second was not is an
 * account with the weaker of the two.
 */
export const passwordSchema = z.string().min(12).max(1024);

export const passwordChangeRequestSchema = z.object({
    currentPassword: z.string().min(1),
    newPassword: passwordSchema
});

export type PasswordChangeRequest = z.infer<typeof passwordChangeRequestSchema>;

/**
 * What enrolment hands back: the secret in the two forms an authenticator app accepts. The URI is
 * what a QR code encodes; the secret is what somebody types when the camera is on the other device.
 * Neither is stored anywhere on the client, and the server refuses to hand them out again once the
 * factor is confirmed.
 */
export const totpEnrolmentSchema = z.object({
    secret: z.string(),
    uri: z.string()
});

export type TotpEnrolment = z.infer<typeof totpEnrolmentSchema>;

/** Beginning and ending TOTP enrolment both re-ask for the password: see `AuthService.beginTotp`. */
export const totpBeginRequestSchema = z.object({ password: z.string().min(1) });
export const totpConfirmRequestSchema = z.object({
    code: z.string().regex(/^\d{6}$/)
});
export const totpDisableRequestSchema = z.object({ password: z.string().min(1) });

/**
 * One signed-in device, as its owner sees it. A *family* rather than a token: rotation replaces the
 * token on every refresh, and what a person means by "my laptop" is the chain, not its current link.
 */
export const sessionSummarySchema = z.object({
    familyId: idSchema,
    /** The browser's own description of itself, truncated. Absent for a client that sent none. */
    userAgent: z.string().nullable(),
    ip: z.string().nullable(),
    /** When this device first signed in — the family's oldest link, not its newest. */
    startedAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
    /** The one the request came from. It is offered a sign-out of its own and not a revocation. */
    current: z.boolean()
});

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

// --- passkeys (ADR 0068) -------------------------------------------------------------------------

/**
 * A registered public-key credential, as its owner sees it. The public key and the signature counter
 * are the server's business and are deliberately not here — nothing a client does needs them, and a
 * listing is the shape most likely to end up in a log.
 */
export const passkeySchema = z.object({
    id: idSchema,
    /** What the person called it. Defaulted from the authenticator's own hints at registration. */
    label: z.string(),
    createdAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
    /**
     * `multiDevice` is a passkey that syncs through iCloud, a Google account or a password manager;
     * `singleDevice` lives on one authenticator and dies with it. Worth showing, because it is the
     * difference between losing a laptop and losing an account.
     */
    deviceType: z.enum(["singleDevice", "multiDevice"]),
    backedUp: z.boolean()
});

export type Passkey = z.infer<typeof passkeySchema>;

/**
 * The W3C creation/request options and the authenticator's answers travel **verbatim**. They are
 * `navigator.credentials`' own shapes, they are generated and verified by one library at the other
 * end, and restating them in zod would be a second description of somebody else's structure to keep
 * true. What is checked here is the envelope: which challenge this is an answer to, and that the
 * payload is an object at all.
 */
const webauthnPayloadSchema = z.record(z.string(), z.unknown());

/**
 * Asking for a registration challenge, which is where enrolling a passkey is paid for.
 *
 * The password is re-asked the way TOTP enrolment re-asks it, and for a stronger reason: a passkey
 * signs in on its own and skips the second factor, and changing the password does not remove one. A
 * session alone must therefore not be enough to add a credential that outlives the session.
 *
 * Optional in the wire type only because an account may have no password at all to be asked for —
 * one that signs in through an identity provider, or through the passkeys it already holds. The
 * server decides; an account that has a password does not get to omit it.
 */
export const passkeyChallengeRequestSchema = z.object({
    password: z.string().min(1).max(1024).optional()
});

export type PasskeyChallengeRequest = z.infer<typeof passkeyChallengeRequestSchema>;

export const passkeyChallengeSchema = z.object({
    /** Single-use, five minutes, and the row is deleted whether the answer verifies or not. */
    challengeId: idSchema,
    options: webauthnPayloadSchema
});

export type PasskeyChallenge = z.infer<typeof passkeyChallengeSchema>;

export const passkeyRegisterRequestSchema = z.object({
    challengeId: idSchema,
    label: z.string().min(1).max(120).optional(),
    response: webauthnPayloadSchema
});

export type PasskeyRegisterRequest = z.infer<typeof passkeyRegisterRequestSchema>;

export const passkeyLoginRequestSchema = z.object({
    challengeId: idSchema,
    response: webauthnPayloadSchema
});

export type PasskeyLoginRequest = z.infer<typeof passkeyLoginRequestSchema>;

export const passkeyRenameRequestSchema = z.object({ label: z.string().min(1).max(120) });

/**
 * Whether this deployment can offer passkeys at all, asked before the button is drawn.
 *
 * It is a server answer rather than a client guess because the reason it can be `false` is the
 * server's: WebAuthn binds a credential to an origin, and an origin that is not a secure context has
 * none to bind to. See ADR 0068 for the other half — the desktop app, where the client is what
 * cannot offer them.
 */
export const passkeySupportSchema = z.object({
    available: z.boolean(),
    /** Why not, in a sentence fit to show somebody. Empty when `available`. */
    reason: z.string()
});

export type PasskeySupport = z.infer<typeof passkeySupportSchema>;

/**
 * The prefix on an access token the **desktop app minted for itself**, with no server involved.
 *
 * It authenticates nothing. The local origin hands one over when it is answering for a session it
 * remembers — with no server at all (ADR 0042), or ahead of one while the real refresh is still on
 * its way (ADR 0002) — and the shell carries it as an ordinary bearer, because the shell's belief
 * that it is a page on a server is what the rest of the product is built on.
 *
 * It lives here, in the wire contract, because **both ends have to recognise it**: the app so that it
 * never sends one upstream or remembers it as a credential, and the shell so that it knows the
 * session it is holding is the local one and asks for the real thing behind it.
 */
export const offlineTokenPrefix = "note-offline.";

/** Whether a token is one of those. A server never issues one, so this is false everywhere else. */
export function isOfflineToken(token: string | undefined): boolean {
    return token !== undefined && token.startsWith(offlineTokenPrefix);
}
