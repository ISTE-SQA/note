import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/**
 * Firebase Cloud Messaging's HTTP v1 API, spoken directly (ADR 0211).
 *
 * `firebase-admin` would do this and bring about forty packages with it for two requests: an OAuth
 * token for a service account, which is a JWT signed with the account's RSA key and exchanged at
 * `token_uri`, and one POST per message. Both are below, with the token kept until a minute before
 * it expires.
 */

interface ServiceAccount {
    project_id: string;
    client_email: string;
    private_key: string;
    token_uri: string;
}

export type SendOutcome =
    | { outcome: "sent" }
    /** The token is dead — the app was uninstalled, or its data cleared. The device row should go. */
    | { outcome: "gone" }
    | { outcome: "failed"; status: number; reason: string };

export interface PushTransport {
    send(token: string, data: Record<string, string>): Promise<SendOutcome>;
}

const scope = "https://www.googleapis.com/auth/firebase.messaging";

/** Reads the configured service account, or undefined when there is none. Throws on one that is malformed. */
export function serviceAccount(config: Config): ServiceAccount | undefined {
    let raw = config.FCM_SERVICE_ACCOUNT.trim();
    if (!raw && config.FCM_SERVICE_ACCOUNT_FILE) {
        raw = readFileSync(config.FCM_SERVICE_ACCOUNT_FILE, "utf8");
    }
    if (!raw) {
        return undefined;
    }
    const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const parsed = JSON.parse(json) as Partial<ServiceAccount>;
    if (!parsed.project_id || !parsed.client_email || !parsed.private_key) {
        throw new Error("The FCM service account needs project_id, client_email and private_key");
    }
    return {
        project_id: parsed.project_id,
        client_email: parsed.client_email,
        private_key: parsed.private_key,
        token_uri: parsed.token_uri ?? "https://oauth2.googleapis.com/token"
    };
}

function base64url(value: Buffer | string): string {
    return Buffer.from(value).toString("base64url");
}

/** Sends sealed pushes through FCM's HTTP v1 API, keeping one OAuth token until shortly before it expires. */
export class FcmTransport implements PushTransport {
    private token: { value: string; expiresAt: number } | undefined;
    private pending: Promise<string> | undefined;

    constructor(
        private readonly account: ServiceAccount,
        private readonly endpoint: string,
        private readonly log: Logger,
        private readonly fetcher: typeof fetch = fetch
    ) {}

    private async accessToken(): Promise<string> {
        if (this.token && Date.now() < this.token.expiresAt - 60_000) {
            return this.token.value;
        }
        this.pending ??= this.exchange().finally(() => {
            this.pending = undefined;
        });
        return this.pending;
    }

    private async exchange(): Promise<string> {
        const now = Math.floor(Date.now() / 1000);
        const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
        const claims = base64url(
            JSON.stringify({
                iss: this.account.client_email,
                scope,
                aud: this.account.token_uri,
                iat: now,
                exp: now + 3600
            })
        );
        const signer = createSign("RSA-SHA256");
        signer.update(`${header}.${claims}`);
        const assertion = `${header}.${claims}.${base64url(signer.sign(this.account.private_key))}`;
        const response = await this.fetcher(this.account.token_uri, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
            signal: AbortSignal.timeout(10_000)
        });
        if (!response.ok) {
            throw new Error(`Google refused the service account (${response.status})`);
        }
        const body = (await response.json()) as { access_token?: string; expires_in?: number };
        if (!body.access_token) {
            throw new Error("Google answered without an access token");
        }
        this.token = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 };
        return body.access_token;
    }

    async send(token: string, data: Record<string, string>): Promise<SendOutcome> {
        let bearer: string;
        try {
            bearer = await this.accessToken();
        } catch (error) {
            this.log.warn({ err: error }, "could not get an FCM access token");
            return { outcome: "failed", status: 0, reason: "auth" };
        }
        const url = new URL(`/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`, this.endpoint);
        let response: Response;
        try {
            response = await this.fetcher(url, {
                method: "POST",
                headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
                body: JSON.stringify({
                    message: {
                        token,
                        data,
                        // High priority is what wakes a phone in Doze. Google allows it for a message
                        // that results in something the person sees, which every one of these does.
                        android: { priority: "HIGH", ttl: "86400s" }
                    }
                }),
                signal: AbortSignal.timeout(10_000)
            });
        } catch (error) {
            return { outcome: "failed", status: 0, reason: error instanceof Error ? error.message : "network" };
        }
        if (response.ok) {
            return { outcome: "sent" };
        }
        if (response.status === 401) {
            // The cached token was revoked early; the next send exchanges a fresh one.
            this.token = undefined;
        }
        const text = await response.text().catch(() => "");
        // `UNREGISTERED` is a token that will never work again; `INVALID_ARGUMENT` about the token is
        // one that never did. Anything else is this server's problem, and the device keeps its row.
        if (response.status === 404 || /UNREGISTERED/.test(text)) {
            return { outcome: "gone" };
        }
        if (response.status === 400 && /registration token/i.test(text)) {
            return { outcome: "gone" };
        }
        return { outcome: "failed", status: response.status, reason: text.slice(0, 200) };
    }
}
