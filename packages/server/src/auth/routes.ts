import {
    adminUserSchema,
    adminUserUpdateSchema,
    apiErrorSchema,
    authResultSchema,
    idSchema,
    inviteCreateRequestSchema,
    inviteRedeemRequestSchema,
    inviteSchema,
    loginRequestSchema,
    passkeyChallengeRequestSchema,
    passkeyChallengeSchema,
    passkeyLoginRequestSchema,
    passkeyRegisterRequestSchema,
    passkeyRenameRequestSchema,
    passkeySchema,
    passkeySupportSchema,
    passwordChangeRequestSchema,
    sessionSummarySchema,
    totpBeginRequestSchema,
    totpConfirmRequestSchema,
    totpDisableRequestSchema,
    totpEnrolmentSchema,
    totpRequiredSchema,
    userDirectoryQuerySchema,
    userDirectorySchema,
    userProfileUpdateSchema,
    userSchema,
    userSettingsUpdateSchema
} from "@note/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { normalizeIP } from "@fastify/rate-limit";
import { AppError, unauthorized } from "../http/errors.js";
import {
    downloadCookieName,
    downloadCookieOptions,
    mediaCookieName,
    mediaCookieOptions,
    refreshCookieName,
    refreshCookieOptions
} from "./plugin.js";
import { TotpRequiredError, type IssuedSession, type SessionMeta } from "./service.js";

/** What a session row records about the device that opened it: user agent (capped) and address. */
function sessionMeta(request: FastifyRequest): SessionMeta {
    return {
        userAgent: request.headers["user-agent"]?.slice(0, 512),
        ip: request.ip
    };
}

/**
 * Splits the issued session: the refresh token goes into its cookie, the rest into the body.
 *
 * The access token is additionally set as the media cookie (ADR 0005), which is the only way an
 * `<img>` or an `<a download>` pointed at a blob can be authenticated — those carry cookies and
 * nothing else. It is the same token, scoped to `/api/blobs`, and it is re-set on every refresh, so
 * it is never valid for longer than the header form of itself.
 */
function sendSession(app: FastifyInstance, reply: FastifyReply, issued: IssuedSession) {
    const { refreshToken, ...body } = issued;
    void reply.setCookie(refreshCookieName, refreshToken, refreshCookieOptions(app.config));
    void reply.setCookie(mediaCookieName, body.accessToken, mediaCookieOptions(app.config));
    void reply.setCookie(downloadCookieName, body.accessToken, downloadCookieOptions(app.config));
    return body;
}

/**
 * Everything under `/api/auth`, the user directory and passkeys, registered in the order the groups
 * below appear. Each group is one concern: signing in, a session, a profile, the people on the
 * instance, invitations, credentials, devices, passkeys.
 */
export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
    registerLoginRoute(app);
    registerSessionRoutes(app);
    registerProfileRoutes(app);
    registerProfileWrites(app);
    registerPeopleRoutes(app);
    registerInviteIssueRoutes(app);
    registerInviteRedeemRoute(app);
    registerInviteRevokeRoute(app);
    registerPasswordChangeRoute(app);
    registerTotpRoutes(app);
    registerDeviceRoutes(app);
    registerPasskeyListRoutes(app);
    registerPasskeyRegistrationRoutes(app);
    registerPasskeyManagementRoutes(app);
    registerPasskeyLoginRoutes(app);
}

/** `POST /api/auth/login`: password (and TOTP) sign-in, limited per address and account. */
function registerLoginRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/auth/login",
        {
            config: {
                rateLimit: {
                    // Keyed by address *and* account: credential stuffing targets one account from
                    // many addresses, and a shared office address must not lock everyone out because
                    // one person is mistyping their password. The ceiling is configuration rather
                    // than a constant — see `LOGIN_RATE_LIMIT`, which the e2e run raises because it
                    // signs one account in far more often than a person would.
                    max: app.config.LOGIN_RATE_LIMIT,
                    timeWindow: "1 minute",
                    // The address normalised as the global limit's is (`http/app.ts`), so rotating
                    // through an IPv6 /64 is not a fresh set of guesses per address.
                    keyGenerator: (request: { ip: string; body?: unknown }) => {
                        const email = (request.body as { email?: string } | undefined)?.email ?? "";
                        return `${normalizeIP(request.ip)}:${email.toLowerCase()}`;
                    }
                }
            },
            schema: {
                tags: ["auth"],
                body: loginRequestSchema,
                response: {
                    200: authResultSchema,
                    401: z.union([apiErrorSchema, totpRequiredSchema])
                }
            }
        },
        async (request, reply) => {
            try {
                const issued = await app.authService.login(
                    request.body.email,
                    request.body.password,
                    request.body.totpCode,
                    sessionMeta(request)
                );
                return sendSession(app, reply, issued);
            } catch (error) {
                if (error instanceof TotpRequiredError) {
                    // Not an error condition as far as the client is concerned — it is the second step
                    // of the same flow, so it gets its own shape rather than an error code.
                    return reply.status(401).send({ totpRequired: true });
                }
                throw error;
            }
        }
    );
}

/** Refreshing and ending a session through its cookie. */
function registerSessionRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/auth/refresh",
        {
            config: { rateLimit: { max: app.config.REFRESH_RATE_LIMIT, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                response: { 200: authResultSchema, 401: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const token = request.cookies[refreshCookieName];
            if (!token) {
                throw unauthorized("No session");
            }
            try {
                const issued = await app.authService.refresh(token, sessionMeta(request));
                return sendSession(app, reply, issued);
            } catch (error) {
                // A refresh the server *refused* leaves a cookie behind that will fail forever. Clear it
                // so the client lands on the login screen instead of retrying on every page load. Only
                // a refusal: a database blip answered 500 used to clear a perfectly good session too,
                // and the app then signed out at its next refresh (2026-11-27).
                if (!(error instanceof AppError) || (error.statusCode !== 401 && error.statusCode !== 403)) {
                    throw error;
                }
                void reply.clearCookie(refreshCookieName, refreshCookieOptions(app.config));
                void reply.clearCookie(mediaCookieName, mediaCookieOptions(app.config));
                void reply.clearCookie(downloadCookieName, downloadCookieOptions(app.config));
                throw error;
            }
        }
    );

    routes.post(
        "/api/auth/logout",
        {
            schema: {
                tags: ["auth"],
                response: { 204: z.null() }
            }
        },
        async (request, reply) => {
            const token = request.cookies[refreshCookieName];
            if (token) {
                await app.authService.logout(token);
            }
            void reply.clearCookie(refreshCookieName, refreshCookieOptions(app.config));
            void reply.clearCookie(mediaCookieName, mediaCookieOptions(app.config));
            void reply.clearCookie(downloadCookieName, downloadCookieOptions(app.config));
            return reply.status(204).send(null);
        }
    );
}

/**
 * An account write, answered with the account and told to this person's other windows and devices
 * (`notify/userChanged`, 2026-12-14): each holds the account it signed in with, and a favourites list
 * written whole from a stale copy overwrote what another device had added.
 */
async function toldElsewhere<T>(app: FastifyInstance, userId: string, update: Promise<T>): Promise<T> {
    const answer = await update;
    app.notify.userChanged(userId);
    return answer;
}

/** The signed-in account itself, read. Its writes are {@link registerProfileWrites}. */
function registerProfileRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/auth/me",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                response: { 200: userSchema, 401: apiErrorSchema }
            }
        },
        async (request) => {
            const user = await app.authService.findUser(request.principal!.userId);
            if (!user) {
                throw unauthorized("Account no longer exists");
            }
            return user;
        }
    );
}

/** Editing the signed-in account: its profile and its settings, each told to its other windows. */
function registerProfileWrites(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.patch(
        "/api/auth/me",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                body: userProfileUpdateSchema,
                response: { 200: userSchema, 400: apiErrorSchema, 401: apiErrorSchema }
            }
        },
        async (request) =>
            toldElsewhere(
                app,
                request.principal!.userId,
                app.authService.updateProfile(request.principal!.userId, request.body)
            )
    );

    routes.patch(
        "/api/auth/me/settings",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                body: userSettingsUpdateSchema,
                response: { 200: userSchema, 401: apiErrorSchema }
            }
        },
        async (request) =>
            toldElsewhere(
                app,
                request.principal!.userId,
                app.authService.updateSettings(request.principal!.userId, request.body)
            )
    );
}

// --- the people on this instance ------------------------------------------------------------

/** The user directory for sharing, and the administrator's account list. */
function registerPeopleRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * The directory the sharing dialog picks from (ADR 0112).
     *
     * Not `requireAdmin`, unlike the account list below it, and that is the decision worth naming. You
     * cannot grant somebody something without naming them, so a product with sharing has a directory
     * whether or not it admits to one — the alternative is a box that wants an exact address, which
     * people work around by sending each other links, which is worse for everybody including the
     * person whose privacy it was meant to protect.
     *
     * What it discloses is a name and an address, of accounts that are not disabled, to somebody who
     * is already signed in to the same instance. It says nothing about roles, settings, sessions, or
     * what anybody owns; the administrative list next door is where that lives and it still needs an
     * administrator.
     */
    routes.get(
        "/api/users",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                querystring: userDirectoryQuerySchema,
                response: { 200: userDirectorySchema, 401: apiErrorSchema }
            }
        },
        async (request) => ({
            items: await app.sharing.directory({
                q: request.query.q,
                ids: request.query.ids?.split(",").map((id) => id.trim()),
                limit: request.query.limit
            })
        })
    );

    // --- administration ----------------------------------------------------------------------------------

    /**
     * The account list, and the two things an administrator can do to one. `requireAdmin` throughout:
     * `role = "admin"` governs accounts, plugins and invitations, which is exactly this and no more —
     * it still confers nothing over anybody's content (see `AclService`).
     */
    routes.get(
        "/api/auth/accounts",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["auth"],
                response: { 200: z.array(adminUserSchema), 403: apiErrorSchema }
            }
        },
        async () => app.authService.listAccounts()
    );

    routes.patch(
        "/api/auth/accounts/:id",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["auth"],
                params: z.object({ id: idSchema }),
                body: adminUserUpdateSchema,
                response: { 200: adminUserSchema, 403: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => app.authService.updateAccount(request.principal!.userId, request.params.id, request.body)
    );
}

// --- invitations ------------------------------------------------------------------------------

/** Creating and listing invitations, both for administrators. */
function registerInviteIssueRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/auth/invites",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["auth"],
                body: inviteCreateRequestSchema,
                response: { 201: inviteSchema, 403: apiErrorSchema, 409: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const invite = await app.authService.createInvite(
                request.principal!.userId,
                request.body.email,
                request.body.role,
                request.body.ttlHours
            );
            return reply.status(201).send(invite);
        }
    );

    routes.get(
        "/api/auth/invites",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["auth"],
                response: { 200: z.array(inviteSchema), 403: apiErrorSchema }
            }
        },
        async () => app.authService.listInvites()
    );
}

/** `POST /api/auth/invites/redeem`: an invitation spent on a new account, which is signed in. */
function registerInviteRedeemRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/auth/invites/redeem",
        {
            config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                body: inviteRedeemRequestSchema,
                response: { 200: authResultSchema, 400: apiErrorSchema, 404: apiErrorSchema, 409: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const issued = await app.authService.redeemInvite(
                request.body.token,
                request.body.displayName,
                request.body.password,
                sessionMeta(request)
            );
            return sendSession(app, reply, issued);
        }
    );
}

/** `DELETE /api/auth/invites/:id`: an administrator revoking an invitation. */
function registerInviteRevokeRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.delete(
        "/api/auth/invites/:id",
        {
            preHandler: app.requireAdmin,
            schema: {
                tags: ["auth"],
                params: z.object({ id: idSchema }),
                response: { 204: z.null(), 403: apiErrorSchema, 404: apiErrorSchema, 409: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await app.authService.revokeInvite(request.principal!.userId, request.params.id);
            return reply.status(204).send(null);
        }
    );
}

// --- your own credentials (M13) ------------------------------------------------------------------

/** `POST /api/auth/me/password`: changing your password, given the current one. */
function registerPasswordChangeRoute(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/auth/me/password",
        {
            preHandler: app.requireUser,
            config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                body: passwordChangeRequestSchema,
                response: { 204: z.null(), 400: apiErrorSchema, 401: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await app.authService.changePassword(
                request.principal!.userId,
                request.principal!.familyId,
                request.body.currentPassword,
                request.body.newPassword
            );
            return reply.status(204).send(null);
        }
    );
}

/** Enrolling (begin, confirm) and removing TOTP on your own account. */
function registerTotpRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/auth/me/totp",
        {
            preHandler: app.requireUser,
            config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                body: totpBeginRequestSchema,
                response: { 200: totpEnrolmentSchema, 401: apiErrorSchema, 409: apiErrorSchema }
            }
        },
        async (request) => app.authService.beginTotp(request.principal!.userId, request.body.password)
    );

    routes.post(
        "/api/auth/me/totp/confirm",
        {
            preHandler: app.requireUser,
            config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                body: totpConfirmRequestSchema,
                response: { 200: userSchema, 400: apiErrorSchema, 401: apiErrorSchema, 409: apiErrorSchema }
            }
        },
        async (request) => app.authService.confirmTotp(request.principal!.userId, request.body.code)
    );

    routes.delete(
        "/api/auth/me/totp",
        {
            preHandler: app.requireUser,
            config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
            // A body on DELETE, because what is being sent is a password and a query string is
            // written down by every proxy between here and the browser.
            schema: {
                tags: ["auth"],
                body: totpDisableRequestSchema,
                response: { 200: userSchema, 401: apiErrorSchema }
            }
        },
        async (request) => app.authService.disableTotp(request.principal!.userId, request.body.password)
    );
}

// --- the devices you are signed in on ------------------------------------------------------------

/** Listing your sessions and revoking one or all the others. */
function registerDeviceRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.get(
        "/api/auth/sessions",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                response: { 200: z.array(sessionSummarySchema), 401: apiErrorSchema }
            }
        },
        async (request) => app.authService.listSessions(request.principal!.userId, request.principal!.familyId)
    );

    routes.delete(
        "/api/auth/sessions/:familyId",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                params: z.object({ familyId: idSchema }),
                response: { 204: z.null(), 400: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await app.authService.revokeSession(
                request.principal!.userId,
                request.principal!.familyId,
                request.params.familyId
            );
            return reply.status(204).send(null);
        }
    );

    routes.post(
        "/api/auth/sessions/revoke-others",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                response: { 200: z.object({ revoked: z.number().int().nonnegative() }), 401: apiErrorSchema }
            }
        },
        async (request) => ({
            revoked: await app.authService.revokeOtherSessions(request.principal!.userId, request.principal!.familyId)
        })
    );
}

// --- passkeys (ADR 0068) --------------------------------------------------------------------------

/** Whether passkeys work here, and your passkeys. */
function registerPasskeyListRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * Public, and deliberately so: the login page has to know whether to draw the button before
     * anybody has signed in. It says nothing about any account — only what this deployment's origin
     * can support.
     */
    routes.get(
        "/api/auth/passkeys/support",
        {
            schema: {
                tags: ["auth"],
                response: { 200: passkeySupportSchema }
            }
        },
        async () => app.passkeys.supported()
    );

    routes.get(
        "/api/auth/passkeys",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                response: { 200: z.array(passkeySchema), 401: apiErrorSchema }
            }
        },
        async (request) => app.passkeys.list(request.principal!.userId)
    );
}

/** Registering a new passkey: the password-bought challenge, then the authenticator's answer. */
function registerPasskeyRegistrationRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.post(
        "/api/auth/passkeys/challenge",
        {
            preHandler: app.requireUser,
            config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                body: passkeyChallengeRequestSchema,
                response: { 200: passkeyChallengeSchema, 400: apiErrorSchema, 401: apiErrorSchema }
            }
        },
        async (request) => {
            // The password buys the challenge, and the challenge is what `POST /api/auth/passkeys`
            // spends: single-use, five minutes, bound to this account. Asking here rather than at
            // registration also puts the question before the authenticator's prompt instead of
            // after it, which is the order the person is expecting to answer them in.
            await app.authService.reauthenticate(
                request.principal!.userId,
                request.body.password,
                request.principal!.familyId
            );
            return app.passkeys.registrationChallenge(request.principal!.userId);
        }
    );

    routes.post(
        "/api/auth/passkeys",
        {
            preHandler: app.requireUser,
            config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                body: passkeyRegisterRequestSchema,
                response: { 201: passkeySchema, 400: apiErrorSchema, 401: apiErrorSchema, 409: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const passkey = await app.passkeys.register(
                request.principal!.userId,
                request.body.challengeId,
                request.body.response,
                request.body.label
            );
            return reply.status(201).send(passkey);
        }
    );
}

/** Renaming and removing one of your passkeys. */
function registerPasskeyManagementRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    routes.patch(
        "/api/auth/passkeys/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                params: z.object({ id: idSchema }),
                body: passkeyRenameRequestSchema,
                response: { 200: passkeySchema, 401: apiErrorSchema, 404: apiErrorSchema }
            }
        },
        async (request) => app.passkeys.rename(request.principal!.userId, request.params.id, request.body.label)
    );

    routes.delete(
        "/api/auth/passkeys/:id",
        {
            preHandler: app.requireUser,
            schema: {
                tags: ["auth"],
                params: z.object({ id: idSchema }),
                response: { 204: z.null(), 401: apiErrorSchema, 404: apiErrorSchema, 409: apiErrorSchema }
            }
        },
        async (request, reply) => {
            await app.passkeys.remove(request.principal!.userId, request.params.id);
            return reply.status(204).send(null);
        }
    );
}

/** Signing in with a passkey: the challenge and its verification. */
function registerPasskeyLoginRoutes(app: FastifyInstance): void {
    const routes = app.withTypeProvider<ZodTypeProvider>();

    /**
     * The two public halves of signing in with one. Rate-limited by address alone — unlike the
     * password route there is no account name to key on, because not naming one is the point.
     */
    routes.post(
        "/api/auth/passkeys/login/challenge",
        {
            config: { rateLimit: { max: app.config.LOGIN_RATE_LIMIT, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                response: { 200: passkeyChallengeSchema, 400: apiErrorSchema }
            }
        },
        async () => app.passkeys.loginChallenge()
    );

    routes.post(
        "/api/auth/passkeys/login",
        {
            config: { rateLimit: { max: app.config.LOGIN_RATE_LIMIT, timeWindow: "1 minute" } },
            schema: {
                tags: ["auth"],
                body: passkeyLoginRequestSchema,
                response: { 200: authResultSchema, 400: apiErrorSchema, 401: apiErrorSchema, 403: apiErrorSchema }
            }
        },
        async (request, reply) => {
            const { userId } = await app.passkeys.verifyLogin(request.body.challengeId, request.body.response);
            const issued = await app.authService.loginWithPasskey(userId, sessionMeta(request));
            return sendSession(app, reply, issued);
        }
    );
}
