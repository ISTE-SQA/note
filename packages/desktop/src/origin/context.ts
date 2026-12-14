import type { OriginOptions } from "../origin.js";
import type { Reachability } from "./reachability.js";

/**
 * What the parts of the local origin share (ADR 0002).
 *
 * `LocalOrigin` holds one of these and every module under `origin/` is a set of steps over it, so the
 * state stays one instance however many files the steps are spread across: the options as they are
 * at the moment of a request, what this proxy believes about the server, and the bearer the window
 * last used.
 */
export interface OriginContext {
    /**
     * The origin's options, read at the moment of each request — `LocalOrigin.attachCopy` swaps the
     * copy's parts in and out of this very object.
     */
    readonly options: OriginOptions;
    /** Whether the server has been answering, and how long it is given. */
    readonly reach: Reachability;
    /**
     * The access token the window last used, kept so the main process can speak for the session.
     *
     * The updater needs a credential — the release feed is behind `requireUser`, because an instance
     * that answers "which Note is this and what version does it run" to anybody has told a stranger
     * the first half of an exploit. There was no good way to get one. Minting a fresh token from the
     * held refresh cookie is the obvious idea and is *wrong*: refresh rotates, so a second consumer
     * of it races the window and reuse detection would revoke the whole family — the app would sign
     * itself out to check for an update.
     *
     * So nothing is minted. Every `/api/*` request the page makes passes through this proxy carrying
     * the bearer it already has, and this remembers the last one. It is always current, because the
     * page refreshes it for its own reasons, and it adds no credential, no bridge method and no
     * second authentication path. Undefined until the window has made one authenticated request,
     * which is what {@link Updater} treats as "not signed in yet".
     */
    bearer: string | undefined;
    /**
     * The key the offline tokens this process mints are MACed with (`held-session.ts`, M11 of the
     * 2026-12-14 review). Random per launch, and made again when the session ends, so a token outlives
     * neither.
     */
    offlineKey: Buffer;
    /**
     * A refresh the window went on without, still running upstream (`late-refresh.ts`). The next
     * refresh waits for it, so it presents the cookie that one is answered with.
     */
    settlingRefresh?: Promise<void>;
}
