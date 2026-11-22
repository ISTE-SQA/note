import type { BrowserWindow, WebContents } from "electron";
import type { Logger } from "./logger.js";

/**
 * What a window's renderer says, in `desktop.log` beside what the main process says.
 *
 * The main process logs a launch up to the window's first paint and stops, because that is where its
 * part ends — and "the window is there and nothing is in it for ten seconds" is everything after
 * that: the shell's scripts, the session, the plugins, the tree, a plugin's bundle. The shell measures
 * those itself (`packages/client/src/lib/boot-timeline.ts`) and says them as one `[note:boot]` line
 * on its console, which nothing would ever read in a packaged app. So this copies:
 *
 * - **that line**, parsed, at `info`;
 * - **the shell's warnings and errors**, which are the rest of what somebody debugging a launch wants,
 *   rate-limited — a renderer stuck retrying something can warn several times a second for an hour,
 *   and a log that grows by a megabyte a minute is one nobody will send;
 * - **the page's own milestones** — navigation started, DOM ready, loaded, a load that failed, a
 *   renderer that died — against the same `sinceLaunchMs` clock the main process's lines carry, so
 *   the two halves of a launch read as one timeline.
 *
 * Nothing about the renderer's contract changes: an older shell simply says no `[note:boot]` line.
 */

/** Warnings and errors let through per window per minute; one line then says how many were not. */
const PER_MINUTE = 60;

/**
 * Copies a window's console warnings and errors, and its crashes, into this process's log, at a
 * bounded rate per window.
 */
export function watchRenderer(window: BrowserWindow, log: Logger, sinceLaunch: () => number): void {
    const contents = window.webContents;
    const allowed = rateLimiter(log);

    contents.on("console-message", (details) => {
        const message = details.message;
        if (message.startsWith("[note:boot] ")) {
            log.info({ sinceLaunchMs: sinceLaunch(), boot: parse(message.slice(12)) }, "the shell's launch");
            return;
        }
        if (details.level !== "warning" && details.level !== "error") {
            return;
        }
        if (!allowed()) {
            return;
        }
        const fields = { source: sourceOf(details.sourceId), line: details.lineNumber, text: message.slice(0, 2000) };
        if (details.level === "error") {
            log.error(fields, "the window reported an error");
        } else {
            log.warn(fields, "the window reported a warning");
        }
    });

    watchPageMilestones(contents, log, sinceLaunch);
}

/**
 * A gate that lets `PER_MINUTE` lines through per minute, counted from its creation; the first call
 * of a new minute logs how many of the last one it held back.
 */
function rateLimiter(log: Logger): () => boolean {
    let windowStart = Date.now();
    let written = 0;
    let dropped = 0;

    return (): boolean => {
        const now = Date.now();
        if (now - windowStart >= 60_000) {
            if (dropped > 0) {
                log.warn({ dropped }, "the window said more than this log keeps; the rest of that minute was left out");
            }
            windowStart = now;
            written = 0;
            dropped = 0;
        }
        if (written >= PER_MINUTE) {
            dropped += 1;
            return false;
        }
        written += 1;
        return true;
    };
}

/** Logs the page's own milestones — loading, ready, loaded, failed, gone, hung — on the launch clock. */
function watchPageMilestones(contents: WebContents, log: Logger, sinceLaunch: () => number): void {
    contents.on("did-start-loading", () => log.info({ sinceLaunchMs: sinceLaunch() }, "the window started loading"));
    contents.on("dom-ready", () => log.info({ sinceLaunchMs: sinceLaunch() }, "the window's document is ready"));
    contents.on("did-finish-load", () => log.info({ sinceLaunchMs: sinceLaunch() }, "the window finished loading"));
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
        if (isMainFrame) {
            log.warn(
                { sinceLaunchMs: sinceLaunch(), code, description, path: pathOf(url) },
                "the window failed to load"
            );
        }
    });
    contents.on("render-process-gone", (_event, details) =>
        log.error({ reason: details.reason, exitCode: details.exitCode }, "the window's renderer went away")
    );
    contents.on("unresponsive", () => log.warn({ sinceLaunchMs: sinceLaunch() }, "the window stopped responding"));
    contents.on("responsive", () => log.info({ sinceLaunchMs: sinceLaunch() }, "the window is responding again"));
}

function parse(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return text.slice(0, 2000);
    }
}

/** The script's path on the local origin, without the host and never with the launch secret. */
function sourceOf(sourceId: string): string {
    return pathOf(sourceId);
}

function pathOf(url: string): string {
    try {
        return new URL(url).pathname;
    } catch {
        return url.slice(0, 200);
    }
}
