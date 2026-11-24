import type { IncomingMessage, ServerResponse } from "node:http";
import { performance as perf, type EventLoopUtilization } from "node:perf_hooks";
import { URL } from "node:url";
import type { OriginOptions } from "../origin.js";
import { watchLoopStalls, type LoopStalls } from "../loop-stalls.js";
import type { RequestCost } from "../request-cost.js";
import { fromCopyHeader, offlineHeader } from "./headers.js";

/**
 * How long each answer to the window took, and where that time went: the slow-answer log line and
 * the `Server-Timing` metrics this origin adds to every answer (2026-10-19).
 *
 * A module of its own because it is instrumentation wrapped around every request rather than part
 * of answering any of them — it owns the event-loop stall watcher and touches nothing but the head
 * of the response on its way out.
 */

/** How far back before a request's arrival `Server-Timing: prior` looks. See `RequestTiming.markTiming`. */
const PRIOR_MS = 2_000;

/** Times every request the local origin answers; started and stopped with the origin's server. */
export class RequestTiming {
    /** For `Server-Timing: stalled` — see {@link RequestTiming.time}. */
    private stalls: LoopStalls | undefined;

    constructor(private readonly options: OriginOptions) {}

    /** Starts watching the event loop for stalls, unless it is already being watched. */
    start(): void {
        this.stalls ??= watchLoopStalls();
    }

    /** Stops watching the event loop; a later {@link start} watches afresh. */
    stop(): void {
        this.stalls?.stop();
        this.stalls = undefined;
    }

    /**
     * A slow answer, in the log — with where it came from, because that is the whole question.
     *
     * Everything the window loads comes through here: the shell's scripts out of the cache, every
     * `/api/*` read from the server or the copy, each plugin's bundle. A launch that shows a window
     * and then nothing for ten seconds is, more often than not, one of these waiting on a server that
     * is slow, far away, or resolving to an address that never answers — and the renderer's own
     * timeline (`renderer-log.ts`) can say *that* it waited but not *on what*.
     *
     * Two thresholds: during the first two minutes, anything slower than a quarter of a second is a
     * candidate for a slow launch; after that only what a person would notice. Path only — the query
     * of the first navigation carries the launch secret.
     *
     * **And every answer says, in `Server-Timing`, how long it was here** (2026-10-19): `local` from
     * the request arriving to the head going out, and `stalled` for how much of that the event loop
     * was held by something else. Beside `upstream` (the server's share, set in `forward`, forward.ts) an
     * exported open can then split a slow read into the network, this machine's own work and this
     * machine being busy — which an answer out of the copy, with no `upstream`, could not say at all.
     */
    time(request: IncomingMessage, response: ServerResponse, cost: RequestCost): void {
        const started = performance.now();
        const loop = perf.eventLoopUtilization();
        // Heard as the head goes out, because `writeHead(status, { … })` — which is how the copy's
        // answers are marked — does not always leave its headers where `getHeader` can read them.
        let marked: string | undefined;
        const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
        response.writeHead = ((...args: unknown[]) => {
            let headers: Record<string, unknown> | undefined;
            // Raw header pairs are passed through untouched: Node refuses them beside `setHeader`.
            const raw = args.some((arg) => Array.isArray(arg));
            for (const arg of args) {
                if (arg && typeof arg === "object" && !Array.isArray(arg)) {
                    headers = arg as Record<string, unknown>;
                    const names = Object.keys(arg).map((name) => name.toLowerCase());
                    marked = names.includes(offlineHeader)
                        ? "copy, offline"
                        : names.includes(fromCopyHeader)
                          ? "copy"
                          : marked;
                }
            }
            try {
                if (!raw) {
                    this.markTiming(response, headers, started, loop, cost);
                }
            } catch {
                // A timing is never worth an answer.
            }
            return writeHead(...args);
        }) as typeof response.writeHead;
        response.once("close", () => this.logIfSlow(request, response, started, marked));
    }

    /**
     * Logs an answer that took longer than a person would want — a quarter second while launching, a
     * second after — with where it came from: `marked` when the head said so, else what it carries.
     */
    private logIfSlow(
        request: IncomingMessage,
        response: ServerResponse,
        started: number,
        marked: string | undefined
    ): void {
        const ms = Math.round(performance.now() - started);
        const launching = process.uptime() < 120;
        if (ms < (launching ? 250 : 1000)) {
            return;
        }
        const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        const from =
            marked ??
            (response.getHeader(offlineHeader) !== undefined
                ? "copy, offline"
                : response.getHeader(fromCopyHeader) !== undefined
                  ? "copy"
                  : path.startsWith("/api/")
                    ? "server"
                    : "this machine");
        this.options.log.info(
            {
                method: request.method,
                path,
                status: response.statusCode,
                ms,
                from,
                finished: response.writableFinished,
                sinceLaunchMs: Math.round(process.uptime() * 1000)
            },
            "a slow answer to the window"
        );
    }

    /**
     * The local origin's timings, onto whichever of the two places this answer's headers are:
     *
     * - `local`: from the request reaching this process to its answer starting.
     * - `stalled`: how much of `local` the event loop was held by something else.
     * - `prior` (2026-10-23): how long the loop was held in the {@link PRIOR_MS} before the request
     *   arrived. A request that came in during a stall had already waited that long, outside `local`.
     * - `busy`: how much of `local` the loop spent running anything, this request included. Low
     *   `stalled` with high `busy` is a loop busy with many short pieces of work, none long enough to
     *   count as a stall.
     * - `db` and `db-run`: the request's own database statements, from being asked for to being
     *   answered, and the part of that the database spent running them. The rest is the queue.
     * - `db-ahead`, `db-bg` and `db-bg-max` (2026-11-21): what ran while they queued — other requests'
     *   statements, background ones, and the longest single background one.
     * - `db-deliver` (2026-11-24): how long they took to reach the database's thread — a wait none of
     *   the three above can see, because the thread was busy outside its queue.
     */
    private markTiming(
        response: ServerResponse,
        headers: Record<string, unknown> | undefined,
        started: number,
        loop: EventLoopUtilization,
        cost: RequestCost
    ): void {
        cost.done = true;
        const local = performance.now() - started;
        const metrics: [string, number][] = [
            ["local", local],
            ["stalled", this.stalls?.since(started) ?? 0],
            ["prior", this.stalls?.within(started - PRIOR_MS, started) ?? 0],
            ["busy", perf.eventLoopUtilization(loop).active],
            ["db", cost.db],
            ["db-run", cost.dbRun],
            ["db-ahead", cost.dbAhead],
            ["db-bg", cost.dbBackground],
            ["db-bg-max", cost.dbBackgroundMax],
            ["db-deliver", cost.dbDeliver]
        ];
        const add = (existing: unknown): string =>
            metrics.reduce(
                (header, [name, ms]) => withTiming(header, name, ms),
                existing as string | string[] | undefined
            ) as string;
        const named = headers && Object.keys(headers).find((name) => name.toLowerCase() === "server-timing");
        if (headers && named) {
            headers[named] = add(headers[named]);
        } else if (headers) {
            headers["server-timing"] = add(response.getHeader("server-timing"));
        } else {
            response.setHeader("server-timing", add(response.getHeader("server-timing")));
        }
    }
}

/** `Server-Timing` with one more metric on it, keeping whatever the server already put there. */
export function withTiming(existing: string | string[] | undefined, name: string, ms: number): string {
    const metric = `${name};dur=${ms.toFixed(1)}`;
    const before = Array.isArray(existing) ? existing.join(", ") : existing;
    return before ? `${before}, ${metric}` : metric;
}
