import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { app } from "electron";

/**
 * How this machine writes a time — which the window cannot find out for itself.
 *
 * A browser formats dates for the browser's language, and Chrome happens to line that up with the
 * system on most machines. Electron does not: the renderer gets the app's *display* language, so a
 * Windows set to English with a German region and a 24-hour clock drew "7:35:49 PM" in every corner of
 * Note, while the same server in Chrome drew "19:35". Two things are missing from the page, and this
 * reads both where the operating system keeps them:
 *
 * - **the region**, which is what decides day-before-month and the like: `app.getSystemLocale()`,
 *   which is the regional format rather than the display language;
 * - **the hour cycle**, which on Windows and macOS is a setting of its own that no locale implies —
 *   "English (United States)" with a 24-hour clock is an ordinary configuration.
 *
 * Read once, on the first ask, and kept: none of these change often enough to be worth a process spawn
 * per window.
 */

export interface SystemClock {
    /** The regional format, as a BCP 47 tag. */
    locale: string;
    /** Set only when the system says so explicitly; otherwise the region's own convention stands. */
    hourCycle?: "h12" | "h23";
}

let cached: SystemClock | undefined;

/** This machine's clock settings, read once and kept for the life of the process. */
export function systemClock(): SystemClock {
    cached ??= read();
    return cached;
}

function read(): SystemClock {
    const locale = attempt(() => app.getSystemLocale()) || attempt(() => app.getLocale()) || "en-US";
    const hourCycle =
        process.platform === "win32"
            ? hourCycleOf(windowsShortTime())
            : process.platform === "darwin"
              ? macHourCycle()
              : undefined;
    return { locale, ...(hourCycle ? { hourCycle } : {}) };
}

/**
 * The hour cycle a Windows time pattern asks for: `HH:mm` and `H:mm` are 24-hour, `h:mm tt` is 12.
 * Exported because it is the one piece of this that is worth a test.
 */
export function hourCycleOf(pattern: string): SystemClock["hourCycle"] {
    if (/H/.test(pattern)) {
        return "h23";
    }
    return /h/.test(pattern) ? "h12" : undefined;
}

/**
 * `sShortTime` under the user's International settings — what the taskbar clock is drawn with.
 *
 * Both tools here are named by absolute path. A bare name is looked up on `PATH` and, on Windows, in
 * the current directory first — and this runs on every window load, so a `reg.exe` dropped beside
 * wherever the app was started from would be run with the person's rights.
 */
function windowsShortTime(): string {
    const out = attempt(() =>
        execFileSync(
            join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe"),
            ["query", "HKCU\\Control Panel\\International", "/v", "sShortTime"],
            {
                encoding: "utf8",
                timeout: 2000,
                windowsHide: true
            }
        )
    );
    return /sShortTime\s+REG_SZ\s+(.+)/.exec(out)?.[1]?.trim() ?? "";
}

/** System Settings' "24-hour time" switch, which macOS stores apart from the region. */
function macHourCycle(): SystemClock["hourCycle"] {
    const forced = attempt(() =>
        execFileSync("/usr/bin/defaults", ["read", "-g", "AppleICUForce24HourTime"], {
            encoding: "utf8",
            timeout: 2000
        })
    ).trim();
    return forced === "1" ? "h23" : undefined;
}

/** An answer, or `""` when the platform has none: a missing setting is the ordinary case, not an error. */
function attempt(read: () => string): string {
    try {
        return read();
    } catch {
        return "";
    }
}
