import type { Passkey, PasskeyChallenge, PasskeySupport } from "@note/protocol";
import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { and, eq, lt } from "drizzle-orm";
import { uuidv7 } from "uuidv7";
import type { Config } from "../config.js";
import type { Database } from "../db/index.js";
import { users, webauthnChallenges, webauthnCredentials, type WebauthnCredentialRow } from "../db/schema.js";
import { badRequest, conflict, notFound, unauthorized } from "../http/errors.js";
import type { Logger } from "../logger.js";

/**
 * Passkeys (ADR 0068): signing in with a key pair the authenticator holds instead of a password.
 *
 * **A passkey is a sign-in method, not a second factor.** An assertion with user verification is
 * already two of them — the authenticator is the thing you have, and the PIN or the fingerprint that
 * unlocked it is the thing you know or are — so a passkey login does not go on to ask for a TOTP
 * code even on an account that has one. Demanding both would be asking somebody to prove the same two
 * facts twice, and the usual result of that is that they turn the stronger one off.
 *
 * **The relying party is this deployment's public origin and nothing else.** WebAuthn binds a
 * credential to an origin; a credential made at `note.example.com` is invisible anywhere else, which
 * is the whole of its phishing resistance and is also why the desktop app cannot use these — its
 * shell is served from loopback (ADR 0002), so it is a different origin with a different RP ID. See
 * ADR 0068 for what it does instead.
 */

/** Five minutes. Long enough to find a security key in a drawer, short enough not to sit around. */
const challengeTtlMs = 5 * 60_000;

export interface PasskeyLogin {
    userId: string;
}

/** Registers, lists and verifies passkeys for this deployment's origin (ADR 0068). */
export class PasskeyService {
    /** The RP ID: the origin's host, which is what the browser will compare against. */
    private readonly rpId: string;
    private readonly origin: string;
    private readonly support: PasskeySupport;

    constructor(
        private readonly db: Database,
        private readonly config: Config,
        private readonly log: Logger
    ) {
        const url = new URL(config.PUBLIC_ORIGIN);
        this.rpId = url.hostname;
        this.origin = url.origin;
        this.support = supportOf(url);
    }

    /**
     * Whether this deployment can offer passkeys, and why not when it cannot.
     *
     * Asked by the client before it draws a button, because the alternative is a button that throws:
     * `navigator.credentials.create` refuses outright on an origin that is not a secure context, with
     * a message about HTTPS that reads like a bug in the product rather than a fact about the
     * deployment.
     */
    supported(): PasskeySupport {
        return this.support;
    }

    private requireSupport(): void {
        if (!this.support.available) {
            throw badRequest(this.support.reason);
        }
    }

    async list(userId: string): Promise<Passkey[]> {
        const rows = await this.db
            .select()
            .from(webauthnCredentials)
            .where(eq(webauthnCredentials.userId, userId))
            .orderBy(webauthnCredentials.createdAt);
        return rows.map(toPasskeyDto);
    }

    /**
     * The creation options for a new credential.
     *
     * `excludeCredentials` carries every key this account already has, which is what makes an
     * authenticator that is already registered say so instead of quietly making a second credential
     * the person then cannot tell apart from the first.
     */
    async registrationChallenge(userId: string): Promise<PasskeyChallenge> {
        this.requireSupport();
        const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
        if (!user) {
            throw unauthorized("Account no longer exists");
        }
        const existing = await this.db.select().from(webauthnCredentials).where(eq(webauthnCredentials.userId, userId));

        const options = await generateRegistrationOptions({
            rpName: "Note",
            rpID: this.rpId,
            userName: user.email,
            userDisplayName: user.displayName,
            userID: new TextEncoder().encode(user.id),
            attestationType: "none",
            supportedAlgorithmIDs: passkeyAlgorithms,
            excludeCredentials: existing.map((row) => ({
                id: row.credentialId,
                transports: row.transports as never
            })),
            authenticatorSelection: {
                // Discoverable, because the point of the login button is that it names nobody: the
                // authenticator says which account this is. `preferred` rather than `required` so a
                // security key with no room left for a resident key can still be added as a second
                // way in to an account that already has one.
                residentKey: "preferred",
                userVerification: "preferred"
            }
        });

        const challengeId = await this.storeChallenge(userId, "register", options.challenge);
        return { challengeId, options: options as unknown as Record<string, unknown> };
    }

    /** Verifies the authenticator's answer and stores the credential. */
    async register(
        userId: string,
        challengeId: string,
        response: unknown,
        label: string | undefined
    ): Promise<Passkey> {
        this.requireSupport();
        const expected = await this.takeChallenge(challengeId, "register", userId);

        let verification;
        try {
            verification = await verifyRegistrationResponse({
                response: response as RegistrationResponseJSON,
                expectedChallenge: expected,
                expectedOrigin: this.origin,
                expectedRPID: this.rpId,
                supportedAlgorithmIDs: passkeyAlgorithms,
                // The authenticator may legitimately not verify the person — a security key with no
                // PIN is still a valid second way in, and `residentKey: "preferred"` invited it.
                requireUserVerification: false
            });
        } catch (error) {
            this.log.warn({ userId, error }, "a passkey registration failed to verify");
            throw badRequest("That authenticator's answer could not be verified");
        }
        if (!verification.verified) {
            throw badRequest("That authenticator's answer could not be verified");
        }

        const { credential, credentialDeviceType, credentialBackedUp, aaguid } = verification.registrationInfo;
        await this.refuseRegistered(userId, credential.id);

        const [row] = await this.db
            .insert(webauthnCredentials)
            .values({
                id: uuidv7(),
                userId,
                credentialId: credential.id,
                publicKey: credential.publicKey,
                counter: credential.counter,
                transports: credential.transports ?? [],
                aaguid,
                label: label?.trim() || defaultLabel(credentialDeviceType),
                deviceType: credentialDeviceType,
                backedUp: credentialBackedUp
            })
            .returning();
        this.log.info({ userId, passkeyId: row!.id, deviceType: credentialDeviceType }, "a passkey was registered");
        return toPasskeyDto(row!);
    }

    /** Throws `conflict` when the credential is already registered, to this account or to any other. */
    private async refuseRegistered(userId: string, credentialId: string): Promise<void> {
        const [existing] = await this.db
            .select({ userId: webauthnCredentials.userId })
            .from(webauthnCredentials)
            .where(eq(webauthnCredentials.credentialId, credentialId))
            .limit(1);
        if (existing) {
            // Registered already — to this account (the browser ignored `excludeCredentials`) or, far
            // more interestingly, to another one. Same answer either way; the log carries the rest.
            this.log.warn({ userId, otherUserId: existing.userId }, "a passkey was registered twice");
            throw conflict("That authenticator is already registered");
        }
    }

    /**
     * The request options for signing in. `allowCredentials` is deliberately empty: the credential is
     * discoverable, so the authenticator offers the accounts it holds for this origin and the person
     * picks one. That is what lets the login page ask for nothing at all before the prompt.
     */
    async loginChallenge(): Promise<PasskeyChallenge> {
        this.requireSupport();
        const options = await generateAuthenticationOptions({
            rpID: this.rpId,
            // **Required**, where registration only prefers it. This is the claim a passkey login
            // rests on: the authenticator is the thing you have, and the PIN or fingerprint that
            // unlocked it is the second factor that lets this skip TOTP. A key that merely reports
            // "somebody touched me" has proved one of the two, and cannot be the whole sign-in.
            userVerification: "required"
        });
        const challengeId = await this.storeChallenge(null, "login", options.challenge);
        return { challengeId, options: options as unknown as Record<string, unknown> };
    }

    /**
     * Verifies an assertion and says whose it is.
     *
     * The counter is stored and compared by the library: an authenticator that reports a value no
     * higher than the one we hold has been cloned, and the assertion is refused. A synced passkey
     * reports zero for ever and is exempt, which is not a weakness of ours to fix — a key that exists
     * in three places by design cannot count for all of them.
     *
     * User verification is **required** here and merely preferred at registration, which is not an
     * oversight: a key with no PIN can still be *added* as a second way in to an account that already
     * has one, and still cannot be the whole of a sign-in on its own.
     */
    async verifyLogin(challengeId: string, response: unknown): Promise<PasskeyLogin> {
        this.requireSupport();
        const expected = await this.takeChallenge(challengeId, "login", null);
        const assertion = response as AuthenticationResponseJSON;
        if (typeof assertion?.id !== "string") {
            throw unauthorized("That passkey could not be used");
        }

        const [credential] = await this.db
            .select()
            .from(webauthnCredentials)
            .where(eq(webauthnCredentials.credentialId, assertion.id))
            .limit(1);
        if (!credential) {
            throw unauthorized("That passkey could not be used");
        }

        let verification;
        try {
            verification = await verifyAuthenticationResponse({
                response: assertion,
                expectedChallenge: expected,
                expectedOrigin: this.origin,
                expectedRPID: this.rpId,
                credential: {
                    id: credential.credentialId,
                    // Copied rather than passed: the driver hands back a view over a buffer typed
                    // `ArrayBufferLike`, and the library asks for one over an `ArrayBuffer`. Same
                    // bytes, and a copy is honest where a cast would be a claim about the driver.
                    publicKey: new Uint8Array(credential.publicKey),
                    counter: credential.counter,
                    transports: credential.transports as never
                },
                requireUserVerification: true
            });
        } catch (error) {
            this.log.warn({ passkeyId: credential.id, error }, "a passkey assertion failed to verify");
            throw unauthorized("That passkey could not be used");
        }
        if (!verification.verified) {
            throw unauthorized("That passkey could not be used");
        }

        await this.db
            .update(webauthnCredentials)
            .set({ counter: verification.authenticationInfo.newCounter, lastUsedAt: new Date() })
            .where(eq(webauthnCredentials.id, credential.id));

        return { userId: credential.userId };
    }

    async rename(userId: string, passkeyId: string, label: string): Promise<Passkey> {
        const [row] = await this.db
            .update(webauthnCredentials)
            .set({ label: label.trim() })
            .where(and(eq(webauthnCredentials.id, passkeyId), eq(webauthnCredentials.userId, userId)))
            .returning();
        if (!row) {
            throw notFound("No such passkey");
        }
        return toPasskeyDto(row);
    }

    /**
     * Removes one.
     *
     * Refused when it is the last passkey **and** the account has no password, which is the one way
     * this route can lock somebody out of their own instance. Every other combination leaves a way
     * back in.
     */
    async remove(userId: string, passkeyId: string): Promise<void> {
        const [row] = await this.db
            .select()
            .from(webauthnCredentials)
            .where(and(eq(webauthnCredentials.id, passkeyId), eq(webauthnCredentials.userId, userId)))
            .limit(1);
        if (!row) {
            throw notFound("No such passkey");
        }
        const remaining = await this.db
            .select({ id: webauthnCredentials.id })
            .from(webauthnCredentials)
            .where(eq(webauthnCredentials.userId, userId));
        if (remaining.length === 1) {
            const [user] = await this.db
                .select({ passwordHash: users.passwordHash })
                .from(users)
                .where(eq(users.id, userId))
                .limit(1);
            if (!user?.passwordHash) {
                throw conflict("That is the only way into this account; set a password before removing it");
            }
        }
        await this.db.delete(webauthnCredentials).where(eq(webauthnCredentials.id, passkeyId));
        this.log.info({ userId, passkeyId }, "a passkey was removed");
    }

    /**
     * Drops challenges nobody answered.
     *
     * Called from `storeChallenge` rather than from a scheduled job, because there is no maintenance
     * job to hang it on — `AuthService.pruneSessions` has been waiting for one since Milestone 4 —
     * and a table that is only ever written by the thing that also cleans it cannot grow unbounded.
     * One extra `DELETE` per challenge is not a cost worth a queue.
     */
    async pruneChallenges(): Promise<number> {
        const deleted = await this.db
            .delete(webauthnChallenges)
            .where(lt(webauthnChallenges.expiresAt, new Date()))
            .returning({ id: webauthnChallenges.id });
        return deleted.length;
    }

    private async storeChallenge(userId: string | null, purpose: string, challenge: string): Promise<string> {
        await this.pruneChallenges();
        const id = uuidv7();
        await this.db.insert(webauthnChallenges).values({
            id,
            userId,
            purpose,
            challenge,
            expiresAt: new Date(Date.now() + challengeTtlMs)
        });
        return id;
    }

    /**
     * Reads a challenge and deletes it in the same breath, whatever happens next.
     *
     * Single use is the point: a challenge that survived a failed verification could be answered
     * again, and "again" is what a replay is. Deleting before verifying costs an honest client one
     * retry of a prompt it has to redo anyway.
     */
    private async takeChallenge(challengeId: string, purpose: string, userId: string | null): Promise<string> {
        const [row] = await this.db
            .delete(webauthnChallenges)
            .where(eq(webauthnChallenges.id, challengeId))
            .returning();
        if (!row || row.purpose !== purpose) {
            throw badRequest("That sign-in attempt has expired; try again");
        }
        if (row.expiresAt.getTime() <= Date.now()) {
            throw badRequest("That sign-in attempt has expired; try again");
        }
        if (userId !== null && row.userId !== userId) {
            throw badRequest("That sign-in attempt has expired; try again");
        }
        return row.challenge;
    }
}

function toPasskeyDto(row: WebauthnCredentialRow): Passkey {
    return {
        id: row.id,
        label: row.label,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        deviceType: row.deviceType === "multiDevice" ? "multiDevice" : "singleDevice",
        backedUp: row.backedUp
    };
}

function defaultLabel(deviceType: string): string {
    return deviceType === "multiDevice" ? "Passkey" : "Security key";
}

/**
 * WebAuthn needs a secure context. `https` is one; so is loopback, which is what makes the
 * development instance on `http://localhost:4242` able to exercise this at all.
 */
function supportOf(url: URL): PasskeySupport {
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol === "https:" || loopback) {
        return { available: true, reason: "" };
    }
    return {
        available: false,
        reason: `Passkeys need an https address. This instance is served from ${url.origin}.`
    };
}

/**
 * The key types a passkey may be registered with: EdDSA, ES256, RS256 — what @simplewebauthn 13
 * offered, stated rather than left to the default.
 *
 * Version 14 adds ML-DSA-44 at the front of its default whenever the runtime can verify it, and
 * Node 24 says it can — behind an experimental flag. A passkey registered that way can only ever be
 * checked by a server that still can, so a rollback, an older replica mid-rollout, or a Node that
 * drops the experiment would lock its owner out. Every authenticator that offers ML-DSA offers one
 * of these as well. Widen this deliberately, once the algorithm is stable in the runtime.
 */
const passkeyAlgorithms = [-8, -7, -257];
