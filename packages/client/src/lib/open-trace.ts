import { logger } from "@/lib/logger";
import { OPEN_TRACE_EVENT } from "@note/plugin-api";

/**
 * A timeline of each **open from a notification**, kept so that a slow one can be read afterwards
 * (2026-10-13).
 *
 * Reported: "on mobile, when clicking on notifications, both RC and mail sometimes take extensively
 * long to load". Reading the path found many candidates and no one culprit that could be proved on a
 * development machine — the network after the phone wakes, the lookups made before anything is shown,
 * a workspace mounted cold, a room or folder listed, a message searched for — and the answer depends
 * on which of them a particular tap ran into. So each tap writes down what it waited for.
 *
 * A trace starts when a notification is opened ({@link startOpenTrace}), collects **marks** — from
 * the shell ({@link openMark}) and from plugins (`traceOpen` in `@note/plugin-api`, an event on
 * `window`) — and every request the page made meanwhile, and ends when a plugin says the target is on
 * screen, when nothing has happened for {@link QUIET_MS}, or after {@link LIMIT_MS}. The last
 * {@link KEPT} are kept in local storage, so they survive the app being closed, and Settings →
 * Notifications copies them out. Each finished trace is also logged as one `[note:open]` line.
 *
 * Nothing in here may throw into the open it is measuring: every step is wrapped.
 */

export interface OpenTraceMark {
    name: string;
    /** Milliseconds since the trace started. */
    ms: number;
    detail?: unknown;
}

export interface OpenTraceRequest {
    path: string;
    /**
     * What was asked, in outline (2026-10-23): a batch's number of ids, and a listing's `limit`, `sort`,
     * `dir` and `type`, with only whether it had a `query` or an `after`. That is enough to tell two
     * listings of one level asked differently from the same one asked twice. No values that could be
     * a token or the user's text.
     */
    ask?: string;
    /** When it started, in milliseconds since the trace started. */
    at: number;
    ms: number;
    /** Until the first byte of the answer, where the browser could tell. */
    waitMs?: number;
    /**
     * Until the request was sent (2026-10-23): time spent queued in the browser for a connection.
     * The WebView keeps six connections to an origin, and a burst of reads waits its turn here.
     * Small `sentMs` with a long wait and a short `local` means the app's core took the request late.
     */
    sentMs?: number;
    /**
     * `Server-Timing`, by name: `app` is the server's handler, `upstream` the Android app's wait on
     * the server. What is left of `ms` after `upstream` is the phone; between the two, the network.
     * From the Android/desktop app (2026-10-19) also `local`, from the request reaching it to the
     * answer starting — `local` − `upstream` is the app's own work — and `stalled`, how much of
     * `local` its event loop was held by something else. No `upstream` means the copy answered.
     * From 2026-10-23 also `prior`, the stalls in the two seconds before the request arrived; `busy`,
     * how much of `local` the loop ran anything at all; and `db` and `db-run`, the request's own
     * statements to the copy's database: total time, and the part spent running. `db` − `db-run` is
     * the time spent queued.
     */
    timing?: Record<string, number>;
}

export interface OpenTrace {
    /** "list" for a row in the notification centre, "system" for the operating system's notification. */
    via: string;
    containerId: string;
    startedAt: string;
    /** How long the page had been running: a few seconds means the tap launched the app. */
    pageAgeMs: number;
    hidden: boolean;
    online: boolean;
    marks: OpenTraceMark[];
    requests: OpenTraceRequest[];
    outcome?: "shown" | "failed" | "quiet" | "limit" | "superseded";
    totalMs?: number;
    /**
     * Marks made in the {@link AFTER_MS} after the open ended, timed from its start like the others
     * (2026-10-19). A mail is shown before its row is found in the list, and that search went on
     * unrecorded — or was recorded under the *next* open, which it then ended as a failure.
     */
    after?: OpenTraceMark[];
}

const STORAGE_KEY = "note:open-traces";
const KEPT = 25;
/** With no new mark for this long, the open is taken to be over: the last mark is where it ended. */
const QUIET_MS = 15_000;
const LIMIT_MS = 90_000;
/** The slowest requests kept per trace — the long tail of fast ones says nothing. */
const REQUESTS_KEPT = 25;
/** How long an ended open still takes marks, as {@link OpenTrace.after}. */
const AFTER_MS = 30_000;
const AFTER_KEPT = 40;

interface Active {
    trace: OpenTrace;
    started: number;
    quiet: ReturnType<typeof setTimeout> | undefined;
    limit: ReturnType<typeof setTimeout>;
    observer: PerformanceObserver | undefined;
    requests: OpenTraceRequest[];
}

let active: Active | undefined;

/** The open that ended last, while it still takes marks — see {@link OpenTrace.after}. */
let ended: { trace: OpenTrace; started: number; until: number } | undefined;

/** Starts tracing an open, ending any still running (which is said to have been superseded). */
export function startOpenTrace(via: string, containerId: string): void {
    try {
        if (active) {
            finishOpenTrace("superseded");
        }
        ended = undefined;
        const started = performance.now();
        const trace: OpenTrace = {
            via,
            containerId,
            startedAt: new Date().toISOString(),
            pageAgeMs: Math.round(started),
            hidden: document.visibilityState === "hidden",
            online: navigator.onLine,
            marks: [],
            requests: []
        };
        const requests: OpenTraceRequest[] = [];
        let observer: PerformanceObserver | undefined;
        try {
            observer = new PerformanceObserver((list) => {
                for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
                    requests.push({
                        path: pathOf(entry.name),
                        ...askOf(entry.name),
                        at: Math.round(entry.startTime - started),
                        ms: Math.round(entry.duration),
                        ...(entry.responseStart > 0 && { waitMs: Math.round(entry.responseStart - entry.startTime) }),
                        ...(entry.requestStart > 0 && { sentMs: Math.round(entry.requestStart - entry.startTime) }),
                        ...timingOf(entry)
                    });
                }
            });
            observer.observe({ type: "resource" });
        } catch {
            observer = undefined;
        }
        active = {
            trace,
            started,
            quiet: undefined,
            limit: setTimeout(() => finishOpenTrace("limit"), LIMIT_MS),
            observer,
            requests
        };
        openMark("start");
    } catch (error) {
        logger.warn("could not start tracing an open", error);
    }
}

/** A step of the open being traced, if one is. */
export function openMark(name: string, detail?: unknown): void {
    const current = active;
    if (!current) {
        markAfter(name, detail);
        return;
    }
    current.trace.marks.push({
        name,
        ms: Math.round(performance.now() - current.started),
        ...(detail !== undefined && { detail })
    });
    clearTimeout(current.quiet);
    current.quiet = setTimeout(() => finishOpenTrace("quiet"), QUIET_MS);
}

/** Ends the open being traced, if one is, and keeps it. */
export function finishOpenTrace(outcome: NonNullable<OpenTrace["outcome"]>, detail?: unknown): void {
    const current = active;
    if (!current) {
        return;
    }
    if (outcome === "shown" || outcome === "failed") {
        openMark(outcome, detail);
    }
    active = undefined;
    clearTimeout(current.quiet);
    clearTimeout(current.limit);
    try {
        // What has finished but not yet been delivered to the observer's callback.
        current.observer?.takeRecords?.();
        current.observer?.disconnect();
    } catch {
        // Nothing to be done about an observer that will not let go.
    }
    const trace = current.trace;
    const last = trace.marks.at(-1)?.ms ?? 0;
    trace.outcome = outcome;
    // Up to the last mark: a quiet or limited trace ended when it last made progress, not when the
    // timer gave up on it.
    trace.totalMs = last;
    trace.requests = [...current.requests]
        .filter((request) => request.at <= last + 1000)
        .sort((left, right) => right.ms - left.ms)
        .slice(0, REQUESTS_KEPT);
    try {
        logger.report(`[note:open] ${JSON.stringify(trace)}`);
    } catch {
        // A logger that cannot say it is no reason to lose the trace.
    }
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([trace, ...openTraces()].slice(0, KEPT)));
    } catch {
        // Private mode or a full store: the trace is still in the log line above.
    }
    ended = { trace, started: current.started, until: performance.now() + AFTER_MS };
}

/** A mark made after its open ended: added to that open's {@link OpenTrace.after}, and kept again. */
function markAfter(name: string, detail: unknown): void {
    const last = ended;
    const now = performance.now();
    if (!last || now > last.until || (last.trace.after?.length ?? 0) >= AFTER_KEPT) {
        return;
    }
    try {
        (last.trace.after ??= []).push({
            name,
            ms: Math.round(now - last.started),
            ...(detail !== undefined && { detail })
        });
        const kept = openTraces();
        const at = kept.findIndex((trace) => trace.startedAt === last.trace.startedAt);
        if (at >= 0) {
            kept[at] = last.trace;
            localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
        }
    } catch {
        // The open itself was kept when it ended; this is only what followed it.
    }
}

/** The traces kept, newest first. */
export function openTraces(): OpenTrace[] {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? (parsed as OpenTrace[]) : [];
    } catch {
        return [];
    }
}

/** Forgets every kept open trace, including the one still collecting follow-up marks. */
export function clearOpenTraces(): void {
    ended = undefined;
    try {
        localStorage.removeItem(STORAGE_KEY);
    } catch {
        // Nothing kept, then.
    }
}

/** Plugins' marks (`traceOpen` in `@note/plugin-api`). Installed once, at module load. */
if (typeof window !== "undefined") {
    window.addEventListener(OPEN_TRACE_EVENT, (event) => {
        const detail = (event as CustomEvent<{ name?: unknown; detail?: unknown; finish?: unknown }>).detail;
        if (!detail || typeof detail.name !== "string") {
            return;
        }
        openMark(detail.name, detail.detail);
        if (detail.finish === "shown" || detail.finish === "failed") {
            finishOpenTrace(detail.finish);
        }
    });
}

/** A path and not a URL: query strings can carry tokens. */
function pathOf(name: string): string {
    try {
        return new URL(name).pathname;
    } catch {
        return name;
    }
}

/** Query parameters whose values say nothing private, kept as they are. */
const PLAIN_PARAMETERS = new Set(["limit", "sort", "dir", "type", "includeDeleted"]);

/** See {@link OpenTraceRequest.ask}. */
function askOf(name: string): { ask?: string } {
    try {
        const parts: string[] = [];
        for (const [key, value] of new URL(name).searchParams) {
            if (key === "ids") {
                parts.push(`ids=${value.split(",").filter(Boolean).length}`);
            } else if (PLAIN_PARAMETERS.has(key)) {
                parts.push(`${key}=${value.slice(0, 40)}`);
            } else {
                parts.push(key);
            }
        }
        return parts.length > 0 ? { ask: parts.join("&") } : {};
    } catch {
        return {};
    }
}

function timingOf(entry: PerformanceResourceTiming): { timing?: Record<string, number> } {
    const timing: Record<string, number> = {};
    for (const metric of entry.serverTiming ?? []) {
        timing[metric.name] = Math.round(metric.duration);
    }
    return Object.keys(timing).length > 0 ? { timing } : {};
}
