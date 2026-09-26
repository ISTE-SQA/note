import { refreshCookieName, userSchema, type User } from "@note/protocol";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "./logger.js";
import { defaultPolicy, type OfflinePolicy } from "./store/store.js";
import { emptyVpnSettings, type VpnMode, type VpnSettings } from "./vpn/settings.js";

/**
 * What server this installation talks to, and what proves who we are (ADR 0002).
 *
 * The **main process owns the session**. Two things follow from that, and both are the reason it is
 * here rather than in the renderer:
 *
 * - The refresh cookie never reaches the page. `LocalOrigin` strips it from every response and puts
 *   it back on the requests that need it, so a compromised plugin cannot read the one credential that
 *   outlives a reload — which in a browser is only true because the cookie is `HttpOnly`, and would
 *   not be true at all if the app kept it in a file the renderer could ask for.
 * - Something can refresh, resync and answer offline with no window open. A session that lived in a
 *   tab would die with the tab.
 *
 * ### At rest
 *
 * The refresh token is encrypted with a key held by the operating system — DPAPI on Windows, the
 * Keychain on macOS, libsecret on Linux — through Electron's `safeStorage`. The server address is
 * not: it is not a secret, and being able to read it from the file is useful when something is wrong.
 * If `safeStorage` says encryption is unavailable (a Linux session with no keyring), the token is not
 * written at all and the user signs in again next launch. Storing it in the clear instead would be a
 * silent downgrade of the one thing this file exists to protect.
 */

/**
 * The prefix on an access token this process made up, when there was no server to ask for one.
 *
 * It is not a credential: no server has ever seen it, and nothing offline reads a bearer — the local
 * origin is guarded by its launch secret and the copy answers by path. Everything in this process
 * that would otherwise pick a bearer up and send it upstream — the updater's, and the socket's hello
 * — checks for this and treats it as not being signed in, which is what it is.
 *
 * Re-exported from `@note/protocol`, where it moved when the **shell** started needing to recognise
 * one too (ADR 0002): a window holding one knows it is running on this machine's own session and
 * asks for the real thing behind it.
 */
export { isOfflineToken, offlineTokenPrefix } from "@note/protocol";

/** The subset of Electron's `safeStorage` this needs, so the store can be tested without Electron. */
export interface SecretBox {
    isEncryptionAvailable(): boolean;
    encryptString(plain: string): Buffer;
    decryptString(encrypted: Buffer): string;
}

interface Persisted {
    serverUrl?: string;
    /** Base64 of the encrypted refresh cookie, exactly as the server set it (`name=value`). */
    refresh?: string;
    /**
     * Who was signed in, base64 of the encrypted user DTO the server last answered with.
     *
     * Sealed rather than written plainly because it is the account's name and address, and because
     * the one place it is read from is the same place the refresh token is: a machine whose keyring
     * will not open cannot have an offline session anyway.
     */
    user?: string;
    /** When the session was last proven against the server, for the offline grace period. */
    lastOnline?: string;
    /** How much of the instance this machine keeps (ADR 0041). */
    policy?: OfflinePolicy;
    /** Whether background copying may use a metered connection (ADR 0211). Absent means no. */
    meteredSync?: boolean;
    /** The local store's key, itself encrypted by the operating system. See `store/crypto.ts`. */
    storeKey?: string;
    /** This installation's identity on the socket. See {@link Session.clientId}. */
    clientId?: string;
    /** The loopback port the shell is served on. See {@link Session.originPort}. */
    originPort?: number;
    /** Where the window was, and how big. See {@link Session.windowBounds}. */
    window?: WindowBounds;
    /** How to get to the server when it is inside a university network (ADR 0048). */
    vpn?: VpnPersisted;
}

/** A window's place on the desktop, as Electron reports and accepts it. */
export interface WindowBounds {
    x?: number;
    y?: number;
    width: number;
    height: number;
    maximized?: boolean;
}

interface VpnPersisted {
    mode?: VpnMode;
    gateway?: string;
    group?: string;
    username?: string;
    /** Base64 of the encrypted password. Never written in the clear; see {@link Session.setVpn}. */
    password?: string;
}

export class Session {
    private state: Persisted = {};
    /** Told when the account a session belongs to changes; see {@link onUserChanged}. */
    private readonly userListeners: ((user: User) => void)[] = [];

    constructor(
        private readonly file: string,
        private readonly box: SecretBox,
        private readonly log: Logger
    ) {
        this.load();
    }

    /**
     * The server, **unless it is one this app would no longer agree to connect to**.
     *
     * `note:configure` refuses a plaintext address that is not on this machine (audit H1), because the
     * shell, every plugin and the next installer all come from it. An address saved before that
     * refusal existed was never checked again: the shell source, the updater, the proxy and the socket
     * all read it from here and used it. So it is checked here, where every one of them asks, and an
     * app holding one behaves as an app with no server — the first-run page — until somebody gives it
     * an address it can trust. The address itself stays in the file; see {@link refusedServerUrl}.
     */
    serverUrl(): string | undefined {
        const stored = this.state.serverUrl;
        return stored && plaintextRefused(stored) ? undefined : stored;
    }

    /** The saved server {@link serverUrl} will not hand out, so the first-run page can say why it is showing. */
    refusedServerUrl(): string | undefined {
        const stored = this.state.serverUrl;
        return stored && plaintextRefused(stored) ? stored : undefined;
    }

    /**
     * Points the app at a server. Clears the session with it: a refresh token is only meaningful to
     * the server that issued it, and carrying one across would be an authentication attempt against a
     * stranger with somebody else's credential.
     */
    setServerUrl(url: string): void {
        const normalised = new URL(url).origin;
        if (this.state.serverUrl === normalised) {
            return;
        }
        // The session goes: a refresh token means something only to the server that issued it, and
        // carrying one across would be an authentication attempt against a stranger with somebody
        // else's credential. What stays is what belongs to *this machine* rather than to that server
        // — its identity on the socket, the key its store is sealed with, and how much it keeps.
        // Whether the store's *contents* stay is the store's business, and they do not: the caller
        // clears it, because a key without its data is worse than neither.
        this.state = {
            serverUrl: normalised,
            policy: this.state.policy,
            storeKey: this.state.storeKey,
            clientId: this.state.clientId,
            // The VPN describes the way to a network, not a relationship with a server. Pointing the
            // app at a different address inside the same university should not make somebody type
            // their university password again.
            vpn: this.state.vpn
        };
        this.save();
        this.log.info({ server: normalised }, "server address set");
    }

    /**
     * Remembers who the session belongs to, from an answer that has just proved it.
     *
     * Every route that mints a session answers with the whole user, so this is fed from the proxy as
     * those go past rather than by asking for anything of its own. It is what lets a launch with no
     * server say who is signed in — the shell needs a user, and `/api/auth/*` is the one thing the
     * local copy is forbidden to keep (ADR 0041), correctly: a copy of a response is not a session.
     */
    rememberUser(user: unknown): void {
        const parsed = userSchema.safeParse(user);
        if (!parsed.success) {
            return;
        }
        if (!this.box.isEncryptionAvailable()) {
            // Nothing is written: a machine that cannot hold the refresh token cannot continue a
            // session offline either, so a note of when it last could is a note about nothing.
            return;
        }
        const previous = this.user()?.id;
        this.state.user = this.box.encryptString(JSON.stringify(parsed.data)).toString("base64");
        this.state.lastOnline = new Date().toISOString();
        this.save();
        if (previous !== parsed.data.id) {
            for (const listener of this.userListeners) {
                listener(parsed.data);
            }
        }
    }

    /**
     * Called when the answer to "whose session is this" changes: a first sign-in, or somebody else
     * signing in on the same installation. The local copy is opened per account (ADR 0112), and this
     * is how it learns which one.
     */
    onUserChanged(listener: (user: User) => void): void {
        this.userListeners.push(listener);
    }

    /** Who this session belongs to, as far as the last answer from the server said. */
    user(): User | undefined {
        const stored = this.state.user;
        if (!stored) {
            return undefined;
        }
        try {
            const parsed = userSchema.safeParse(JSON.parse(this.box.decryptString(Buffer.from(stored, "base64"))));
            return parsed.success ? parsed.data : undefined;
        } catch (error) {
            this.log.warn({ err: error }, "the stored user could not be read");
            return undefined;
        }
    }

    /** When the session was last proven against the server, in milliseconds, or undefined. */
    provenAt(): number | undefined {
        const stored = this.state.lastOnline ? Date.parse(this.state.lastOnline) : Number.NaN;
        return Number.isFinite(stored) ? stored : undefined;
    }

    /** The `Cookie` header value to send with `/api/auth/*`, or undefined when there is no session. */
    refreshCookie(): string | undefined {
        const stored = this.state.refresh;
        if (!stored) {
            return undefined;
        }
        try {
            return this.box.decryptString(Buffer.from(stored, "base64"));
        } catch (error) {
            this.log.warn({ err: error }, "stored session could not be decrypted; signing out");
            this.state.refresh = undefined;
            this.save();
            return undefined;
        }
    }

    /**
     * Takes the `Set-Cookie` headers off a proxied response.
     *
     * **Only the one named {@link refreshCookieName}**, and the name is the whole of the fix: a
     * session response carries three cookies, not one. The refresh token comes first, then the media
     * cookie (ADR 0005) and the download cookie (ADR 0101), which are short-lived access tokens for
     * the two things a browser fetches as a navigation. This used to keep whichever came last, so
     * every installation sealed `note_download=<access token>` where its refresh token belonged and
     * sent that to `/api/auth/refresh` on the next launch — answered 401, which reads as being signed
     * out every time the app is closed. Neither of the other two is any use to this process anyway:
     * the origin authenticates blob reads with the bearer it already holds.
     *
     * A cookie whose value is empty is the server signing us out, which is honoured rather than
     * ignored.
     */
    absorbCookies(headers: readonly string[]): void {
        for (const header of headers) {
            const [pair] = header.split(";");
            if (!pair) {
                continue;
            }
            const separator = pair.indexOf("=");
            if (separator < 0) {
                continue;
            }
            if (pair.slice(0, separator).trim() !== refreshCookieName) {
                continue;
            }
            const value = pair.slice(separator + 1).trim();
            if (value === "") {
                this.state.refresh = undefined;
                this.save();
                this.log.info("session cleared by the server");
                continue;
            }
            if (!this.box.isEncryptionAvailable()) {
                this.log.warn("no OS keyring; the session will not survive a restart");
                return;
            }
            this.state.refresh = this.box.encryptString(pair.trim()).toString("base64");
            this.state.lastOnline = new Date().toISOString();
            this.save();
        }
    }

    /**
     * How much of the instance is kept locally. Defaults to the middle answer rather than to nothing,
     * because somebody who installed a desktop application has already said they want it on the
     * machine — and rather than to everything, because that is a decision about disk space that
     * should be made on purpose.
     */
    policy(): OfflinePolicy {
        return this.state.policy ?? defaultPolicy;
    }

    /**
     * Whether the copy's background work may run on a metered connection (ADR 0211). **No** until
     * somebody says yes: a phone that fills a gigabyte copy over its data plan the first time it is
     * away from Wi-Fi has spent somebody's money without asking.
     */
    meteredSync(): boolean {
        return this.state.meteredSync === true;
    }

    setMeteredSync(allowed: boolean): void {
        this.state.meteredSync = allowed;
        this.save();
        this.log.info({ allowed }, "background copying on metered connections changed");
    }

    setPolicy(policy: OfflinePolicy): void {
        this.state.policy = policy;
        this.save();
        this.log.info({ policy }, "offline policy changed");
    }

    /**
     * Who this installation is on the socket: the CRDT peer id namespace, and the name presence uses.
     *
     * A browser tab makes a fresh one per tab. This one is **stable across launches**, because the
     * peer it identifies is stable across launches — the documents this process holds carry ops
     * attributed to it, and a new identity every start would make one machine look like a crowd.
     */
    clientId(): string {
        if (!this.state.clientId) {
            this.state.clientId = randomUUID();
            this.save();
        }
        return this.state.clientId;
    }

    /**
     * The loopback port the local origin listens on — **remembered, because it is part of an origin**.
     *
     * `LocalOrigin` bound port 0 and took whatever the operating system handed over, which is the
     * right instinct for a server nobody has to find and the wrong one here: the window's URL is
     * `http://127.0.0.1:<port>`, and that string is the **origin**. Everything a browser keys by
     * origin therefore died with each launch — `localStorage` above all, which under ADR 0008 is
     * where the shell keeps the arrangement you are actually working in, which workspaces are open in
     * the rail, and which plugin updates you have already seen. The web version at a fixed address
     * remembers all of it; the desktop app started every launch as a stranger, and the report was
     * exactly that: "in contrast to the web version, the desktop app does not seem to remember opened
     * workspaces".
     *
     * **What this costs, said plainly.** The port being random per *launch* was one layer of the
     * comment in `origin.ts` — "a page in somebody's browser that guesses the port gets 403". It is
     * now random per *installation*. The layer that does the actual work is untouched: the launch
     * secret is still `randomBytes(24)` minted per start and still checked on every single request,
     * so guessing the port correctly still gets a 403 before the proxy has looked at the path. What
     * an attacker gains is that a port learned once stays learned — and a port they cannot use.
     *
     * Undefined until the first launch has bound one. A port that is taken when the app next starts
     * is not an error: `LocalOrigin` falls back to asking for another, and remembers that instead.
     */
    originPort(): number | undefined {
        return this.state.originPort;
    }

    rememberOriginPort(port: number): void {
        if (this.state.originPort === port) {
            return;
        }
        this.state.originPort = port;
        this.save();
    }

    /**
     * Where the window was last, so it opens where it was left.
     *
     * Every application on the desktop does this and it is only worth a comment because of what it
     * was: a hard-coded 1440×900, centred, on every launch — so a person on a large monitor who had
     * put the window where they wanted it found it back in the middle at half the size, every time.
     * It was part of the same report as the workspaces ({@link Session.originPort}): the app did not
     * remember anything about how it had been left.
     *
     * `maximized` is kept separately because a maximised window's bounds are the screen's, and
     * restoring those as ordinary bounds gives a window that covers the screen and is not maximised —
     * which cannot be un-maximised, only dragged.
     */
    windowBounds(): WindowBounds | undefined {
        return this.state.window;
    }

    rememberWindowBounds(bounds: WindowBounds): void {
        const held = this.state.window;
        if (
            held &&
            held.x === bounds.x &&
            held.y === bounds.y &&
            held.width === bounds.width &&
            held.height === bounds.height &&
            held.maximized === bounds.maximized
        ) {
            return;
        }
        this.state.window = bounds;
        this.save();
    }

    /** The local store's key, made on first use. See `store/crypto.ts` for why it is kept this way. */
    storeKey(): string | undefined {
        return this.state.storeKey;
    }

    rememberStoreKey(value: string): void {
        this.state.storeKey = value;
        this.save();
    }

    // --- the VPN (ADR 0048) -----------------------------------------------------------------------

    /** Everything about the VPN except the password, which has its own way in and no way out. */
    vpn(): VpnSettings {
        const stored = this.state.vpn ?? {};
        return {
            mode: stored.mode ?? emptyVpnSettings.mode,
            gateway: stored.gateway ?? emptyVpnSettings.gateway,
            group: stored.group ?? emptyVpnSettings.group,
            username: stored.username ?? emptyVpnSettings.username
        };
    }

    /**
     * Changes the settings, and the password with them when one is given.
     *
     * The password is sealed by the operating system exactly as the refresh token is, and for the
     * same reason: it is a credential that outlives the process. **If the operating system will not
     * hold it, it is not written at all** and the VPN is left switched off — storing a university
     * password in a plain file on the user's behalf, because their Linux session happens to have no
     * keyring, is not a trade this app gets to make quietly.
     *
     * Passing `password: null` forgets it; passing nothing leaves it alone.
     */
    setVpn(settings: VpnSettings, password?: string | null): { ok: boolean; message?: string } {
        const stored: VpnPersisted = { ...this.state.vpn, ...settings };
        if (password === null) {
            delete stored.password;
        } else if (password !== undefined && password !== "") {
            if (!this.box.isEncryptionAvailable()) {
                return {
                    ok: false,
                    message: "This machine has no keyring for the password to be kept in, so it cannot be saved."
                };
            }
            stored.password = this.box.encryptString(password).toString("base64");
        }
        this.state.vpn = stored;
        this.save();
        this.log.info({ mode: stored.mode, gateway: stored.gateway }, "VPN settings changed");
        return { ok: true };
    }

    vpnPassword(): string | undefined {
        const stored = this.state.vpn?.password;
        if (!stored) {
            return undefined;
        }
        try {
            return this.box.decryptString(Buffer.from(stored, "base64"));
        } catch (error) {
            this.log.warn({ err: error }, "the stored VPN password could not be decrypted; forgetting it");
            delete this.state.vpn?.password;
            this.save();
            return undefined;
        }
    }

    /** Whether the operating system will hold a secret for us at all. */
    canKeepSecrets(): boolean {
        return this.box.isEncryptionAvailable();
    }

    signOut(): void {
        // The policy and the store's key survive: neither is a credential, and a person who signs
        // back in should not have to say again how much of the instance they want on this machine.
        // Whether the *contents* survive is the store's business, and they do not.
        this.state = {
            serverUrl: this.state.serverUrl,
            policy: this.state.policy,
            storeKey: this.state.storeKey,
            clientId: this.state.clientId,
            vpn: this.state.vpn
        };
        this.save();
    }

    // --- persistence ------------------------------------------------------------------------------

    private load(): void {
        try {
            this.state = JSON.parse(readFileSync(this.file, "utf8")) as Persisted;
        } catch {
            // No file yet, or one this version cannot read. Either way this is a first run.
            this.state = {};
        }
    }

    private save(): void {
        try {
            mkdirSync(dirname(this.file), { recursive: true });
            writeFileSync(this.file, JSON.stringify(this.state, null, 2), { mode: 0o600 });
        } catch (error) {
            this.log.error({ err: error }, "could not write the session file");
        }
    }
}

/** An address on this machine, where plaintext costs nothing because nothing is on a wire. */
export function loopback(hostname: string): boolean {
    const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Whether a server address is one this app refuses: anything but `https:`, unless it is on this
 * machine. The development instance is `http://localhost:4242`, which is why loopback is allowed.
 */
export function plaintextRefused(address: string | URL): boolean {
    let url: URL;
    try {
        url = typeof address === "string" ? new URL(address) : address;
    } catch {
        return true;
    }
    return url.protocol !== "https:" && !loopback(url.hostname);
}

export const sessionFileName = "session.json";

export function sessionFile(userData: string): string {
    return join(userData, sessionFileName);
}
