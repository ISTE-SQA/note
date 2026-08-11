import { z } from "zod";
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

export const userSchema = z.object({
    id: idSchema,
    email: z.email(),
    displayName: z.string(),
    role: z.enum(userRoles),
    /** Set once the user has confirmed a TOTP secret. Enrolment lives behind the settings dialog. */
    totpEnabled: z.boolean(),
    createdAt: z.iso.datetime()
});

export type User = z.infer<typeof userSchema>;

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
