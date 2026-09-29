import { logger } from "@/lib/logger";

/**
 * How long the shell took to get from a blank window to something to read, step by step.
 *
 * "The app shows a window and then nothing for ten seconds" has a dozen candidates — the shell's own
 * scripts, the session, the plugin registry, the tree, a plugin's bundle, the socket — and a report of
 * it is only useful if it says which. So the steps a launch goes through leave a mark here, and the
 * whole set is said in **one line** once there is content on screen: the milliseconds since the
 * window started loading, the navigation's own timings, and the slowest things the page fetched.
 *
 * The line goes to the console with a `[note:boot]` prefix, always, in production too. In the desktop
 * app the main process copies that line into `desktop.log` (`renderer-log.ts`), which is the file a
 * person can send; in a browser it is in the devtools console, one line per load.
 *
 * Each mark is kept the first time it happens and never moved: a second tree load is not the launch.
 */

const marks: Record<string, number> = {};
const details: Record<string, unknown> = {};
let reported = false;

/** Past this, the line is written anyway and says it did not finish — the case worth reading most. */
const GIVE_UP_MS = 60_000;

/** Records the first time `name` happened, in milliseconds since the window began loading. */
export function bootMark(name: string, detail?: unknown): void {
    if (name in marks) {
        return;
    }
    marks[name] = Math.round(performance.now());
    if (detail !== undefined) {
        details[name] = detail;
    }
    if (reported) {
        // A step that arrived after the line was written — after a give-up, or a login finished
        // later. Said on its own, so a launch that took seventy seconds still says where they went.
        logger.report(`[note:boot] ${JSON.stringify({ late: name, ms: marks[name], detail })}`);
    }
}

/** There is something to read, or a sign-in page to fill in: the launch is over, and is reported. */
export function bootFinished(name: string, detail?: unknown): void {
    bootMark(name, detail);
    report(false);
}

function report(incomplete: boolean): void {
    if (reported) {
        return;
    }
    reported = true;
    clearTimeout(giveUp);
    logger.report(
        `[note:boot] ${JSON.stringify({ ...(incomplete && { incomplete: true }), marks, details, ...pageTimings() })}`
    );
}

/**
 * What the browser measured about loading the page itself: when the HTML arrived and when the
 * document was parsed, and the five slowest fetches, by path. A shell stuck behind one enormous chunk
 * or one plugin bundle from a slow server shows up here and nowhere else.
 */
function pageTimings(): Record<string, unknown> {
    try {
        const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
        const slowest = [...resources]
            .sort((left, right) => right.duration - left.duration)
            .slice(0, 5)
            .map((entry) => ({
                path: pathOf(entry.name),
                ms: Math.round(entry.duration),
                at: Math.round(entry.startTime)
            }));
        return {
            navigation: navigation && {
                html: Math.round(navigation.responseEnd),
                parsed: Math.round(navigation.domContentLoadedEventEnd)
            },
            fetches: resources.length,
            slowest
        };
    } catch {
        return {};
    }
}

/** A path and not a URL: the launch secret rides on the first navigation's query string. */
function pathOf(name: string): string {
    try {
        return new URL(name).pathname;
    } catch {
        return name;
    }
}

const giveUp = setTimeout(() => report(true), GIVE_UP_MS);
