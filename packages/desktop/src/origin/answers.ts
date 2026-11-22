import type { ServerResponse } from "node:http";
import type { RouteName } from "@note/protocol";
import { answerRange } from "../byte-range.js";
import type { OriginContext } from "./context.js";
import { fromCopyHeader, offlineHeader } from "./headers.js";

/**
 * How this machine answers when it answers for itself: the platform's error envelope, a JSON body,
 * and a stored answer replayed — each saying out loud whether it stands in for a server that is not
 * there, is only early, or is the whole answer (ADR 0002, 0135).
 *
 * A module of its own because every path that answers without the server ends here, and the labels
 * it puts on an answer are what the shell reads its whole verdict on being offline from.
 */

/**
 * The policy a file's bytes carry, whoever is answering for them (M2, the 2026-09-08 protocol
 * review).
 *
 * `GET /api/blobs/:id/content` sends `content-security-policy: sandbox; default-src 'none'` and
 * `x-content-type-options: nosniff` on every response, and `blobs/service.ts` says out loud what
 * they are holding up: the inline allowlist keeps `image/svg+xml` on it, because an SVG is how
 * avatars and diagrams are drawn and an `<img>` never executes one — while a *navigation* to the
 * same bytes does, and `sandbox` is the only thing standing between that and script running on the
 * origin.
 *
 * The copy kept the status, the content type and the bytes, and replayed exactly those. On this
 * origin that is worse than on the server's: the loopback origin is the one with the preload's
 * bridge on it, and the launch secret is a `SameSite=Strict` cookie by the time any page can
 * navigate anywhere, so it rides along. It went unnoticed while the copy was filled by a
 * rate-limited HTTP walk into a bounded store; ADR 0103 made it every file the account can read,
 * every attachment the mail mirror has ever fetched from a stranger included.
 *
 * So the policy is reattached here rather than stored: it is a fact about what these bytes *are*,
 * not about what some server said, and the copy holds no headers to have kept it in. Scoped to the
 * blob routes because it is a refusal to run anything — a plugin's asset is a module that must.
 *
 * `content-disposition` is not part of the policy. The type is already doing the security half:
 * `openContent` answers `application/octet-stream` for everything outside the allowlist, and with
 * `nosniff` that is a file to save rather than a page to render. The *name* a saved file gets is
 * written where a download is answered (`savedAs`), from the container it was asked through.
 */
export function blobPolicy(path: string): Record<string, string> {
    return path.split("?", 1)[0]!.startsWith("/api/blobs/")
        ? { "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff" }
        : {};
}

/** `immutableBlob` (from-copy.ts), for a path and query as the copy keys them. */
function immutableBlobPath(path: string): boolean {
    return /^\/api\/blobs\/[^/]+\/content$/.test(path.split("?", 1)[0]!);
}

/** The 503 every `/api/*` request gets before the user has said which server to use. */
export function answerNotConfigured(response: ServerResponse): void {
    response.writeHead(503, { "content-type": "application/json" });
    response.end(
        JSON.stringify({
            error: { code: "not_configured", message: "No server is configured yet." },
            code: "not_configured",
            message: "No server is configured yet."
        })
    );
}

/** The platform's error envelope for a refusal that is not about being offline. See {@link offlineError}. */
export function platformError(code: string, message: string): Record<string, unknown> {
    return { error: { code, message }, code, message };
}

/**
 * The platform's error envelope with the code `offline`, and `copyable` beside it when given.
 *
 * The platform's error shape — **actually the platform's, at last**.
 *
 * This wrote `{ code, message }` for its whole life, one level up from where the shell reads it.
 * `lib/api.ts` takes `error?.error?.message` and falls back to `Request failed with ${status}`, so
 * every sentence this file writes was discarded at the last hop and every offline failure in the
 * product — a PDF, a listing, a search, a send — arrived as the same five words and a number. The
 * three reasons `store/offline.ts` exists to tell apart were flattened back into one string by the
 * envelope, after all the work of keeping them separate.
 *
 * `copyable` stays a top-level field of its own rather than going into `details`, which the platform
 * has already spoken for: it is `Record<string, string>` keyed by JSON path, for saying which field
 * of a request failed validation. A boolean about the copy is not that.
 *
 * The flat fields are written **beside** the envelope rather than replaced by it. Nothing in the
 * shell ever read them, but this main process is installed and the shell is fetched, so the two are
 * versioned apart (CLAUDE.md, "Releasing") — a body that satisfies both readings cannot be the thing
 * that breaks a shell this build has never met.
 */
export function offlineError(message: string, details?: { copyable: boolean }): Record<string, unknown> {
    return {
        error: { code: "offline", message },
        code: "offline",
        message,
        ...details
    };
}

/**
 * `offline` says the answer stands in for a server that is not there. An answer this process gives
 * *instead of* asking — a waiting file's row (ADR 0227) — passes `false` unless the server is
 * believed gone, so the window does not conclude it is offline from an answer that was only quick.
 */
export function answerJson(
    ctx: OriginContext,
    response: ServerResponse,
    status: number,
    body: unknown,
    offline = true
): void {
    const marked = offline || ctx.reach.seemsOffline();
    response.writeHead(status, { "content-type": "application/json", ...(marked && { [offlineHeader]: "1" }) });
    response.end(JSON.stringify(body));
}

/**
 * Answers, and says so — so a call site can be a single `x !== undefined && answered…`.
 *
 * The log line is not decoration. Every other way of answering with no server writes one, and
 * without this the only trace of the model in a debug log was the absence of a 503: an
 * investigation could see which requests failed and not which of the two halves of the copy had
 * satisfied the rest.
 */
export function answeredJson(
    ctx: OriginContext,
    response: ServerResponse,
    route: RouteName | undefined,
    ahead: boolean | "whole",
    body: unknown,
    from = "the model"
): true {
    ctx.options.log.debug({ route, ahead }, `answered from ${from}`);
    if (ahead === "whole") {
        // The answer, as the server would give it — and **saying what this process believes about
        // the server**, because the shell takes every response as a report on that (`api.ts`,
        // `answeringOffline`), and an answer that said nothing while offline would read as online.
        response.writeHead(200, {
            "content-type": "application/json",
            ...(ctx.reach.seemsOffline() && { [offlineHeader]: "1" })
        });
        response.end(JSON.stringify(body));
        return true;
    }
    if (ahead) {
        // Early rather than offline: the window must not conclude the server has gone.
        response.writeHead(200, { "content-type": "application/json", [fromCopyHeader]: "1" });
        response.end(JSON.stringify(body));
        return true;
    }
    answerJson(ctx, response, 200, body);
    return true;
}

/**
 * A stored answer replayed under `path`: offline, early (`ahead`) or the whole answer, with the blob
 * policy reattached, `extra` on top, and only the part of a file's bytes `range` asks for.
 */
export function answerFromStore(
    ctx: OriginContext,
    path: string,
    response: ServerResponse,
    held: { status: number; contentType: string; body: Buffer; fetchedAt: number },
    extra: Record<string, string> = {},
    ahead: boolean | "whole" = false,
    range?: string
): void {
    // A file's bytes, for the part of them a player asked for (`byte-range.ts`). Only a blob, and
    // only one the server answered whole: nothing else this copy keeps is ever asked for in parts.
    const ranged = held.status === 200 && immutableBlobPath(path) ? answerRange(held.body, range) : undefined;
    response.writeHead(ranged?.status ?? held.status, {
        "content-type": held.contentType,
        // Said out loud, so the shell can tell the difference between "the server says this" and
        // "this is what this machine remembers", and show it. Early is not offline (ADR 0002):
        // the server is there and is being asked, so the window must not conclude it has gone.
        // A whole answer says only what this process believes about the server (ADR 0135).
        ...(ahead === "whole"
            ? ctx.reach.seemsOffline() && { [offlineHeader]: "1" }
            : ahead
              ? { [fromCopyHeader]: "1" }
              : { [offlineHeader]: "1" }),
        "x-note-fetched-at": new Date(held.fetchedAt).toISOString(),
        ...blobPolicy(path),
        ...ranged?.headers,
        ...extra
    });
    response.end(ranged?.body ?? held.body);
}
