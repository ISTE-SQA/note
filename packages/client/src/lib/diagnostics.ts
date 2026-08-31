import { answeringOffline } from "@/lib/api";
import { connection } from "@/lib/connection";
import { desktopServerSocket } from "@/lib/desktop-server";
import { lastProbe } from "@/state/probe";
import { reachability } from "@/state/reachability";
import { trailLines } from "@/lib/trail";
import { logger } from "@/lib/logger";

/**
 * One block of text that says what this window and this app believe, for handing to somebody.
 *
 * **Written because reasoning was not working.** A reconnection fault took three rounds of being
 * diagnosed from the outside — each answer plausible, each one wrong about something the application
 * itself knew for certain and had no way to say. The half that knows lives in the main process, is
 * invisible from the window, and writes to a file on a machine nobody debugging it is sitting at.
 *
 * So this is deliberately not a dashboard. It is a report: everything on one clipboard, in an order
 * that reads as a story — what the window thinks, what the app thinks, and the app's own log behind
 * both of them — so that the person with the fault can hand over the whole of it in one gesture and
 * be asked no follow-up questions.
 *
 * Ages rather than timestamps, throughout. The question anybody asks of a line like this is "when,
 * relative to the thing I just watched go wrong", and clock arithmetic in somebody's head is how a
 * report gets read wrong.
 */

/** What the app's own diagnostics answer with. Every field optional: an older app says less. */
export interface AppDiagnostics {
    app?: Record<string, unknown>;
    server?: string | null;
    origin?: Record<string, unknown> | null;
    /** Where this app's requests go: the VPN replaces the client every one of them uses. */
    vpn?: Record<string, unknown> | null;
    gateway?: Record<string, unknown> | null;
    outbox?: Record<string, unknown> | null;
    update?: Record<string, unknown> | null;
    shell?: Record<string, unknown> | null;
    log?: { file?: string | null; level?: string | null; recent?: string[] };
}

interface Bridge {
    desktop?: boolean;
    diagnostics?: () => Promise<AppDiagnostics>;
    log?: (level?: string) => Promise<{ level: string; file: string | null }>;
}

/**
 * Turns the app's file log up or down, for when the ring does not reach back far enough.
 *
 * `undefined` when this app cannot say, which is every app older than this shell.
 */
export async function appLogLevel(level?: "debug" | "info"): Promise<string | undefined> {
    const note = bridge();
    if (note?.desktop !== true || typeof note.log !== "function") {
        return undefined;
    }
    try {
        return (await note.log(level)).level;
    } catch (error) {
        logger.warn("the app would not talk about its log", error);
        return undefined;
    }
}

const bridge = (): Bridge | undefined => (globalThis as { note?: Bridge }).note;

/**
 * How much of the app's log to put on the clipboard.
 *
 * The ring in the main process holds far more than this. What goes here is what somebody can paste
 * into a message without it becoming an attachment — the file path is printed beside it for the case
 * where the answer is further back than this reaches.
 */
const logLines = 400;

function age(at: number | undefined): string {
    if (!at) {
        return "never";
    }
    return `${Math.round((Date.now() - at) / 100) / 10}s ago`;
}

/**
 * Which build of the shell this is.
 *
 * The one question that has needed answering twice already and could not be: a client-side fix
 * reaches an installed app only on a launch where it could reach the server (ADR 0039), so "is the
 * fix even in the thing you are running" is a real question and a person cannot be expected to
 * answer it. The build emits this beside `index.html`; the window reads it back.
 */
async function shellBuild(fromTheApp?: string | null): Promise<string> {
    // The app's answer first: it has the stamp on disk, and a window whose complaint is that requests
    // do not complete is exactly the one whose fetch below comes back "unknown".
    if (fromTheApp) {
        return fromTheApp;
    }
    try {
        const answer = await fetch("/native-contract.json", { signal: AbortSignal.timeout(2_000) });
        const stamp = (await answer.json()) as { contract?: number; build?: string };
        return `${stamp.build ?? "?"} (contract ${stamp.contract ?? "?"})`;
    } catch {
        return "unknown";
    }
}

/** The window's own half, which is all a browser has. */
function shellReport(): string[] {
    const probe = lastProbe.value;
    return [
        "## this window",
        `reachability:      ${reachability.value}`,
        `answered by copy:  ${answeringOffline.value}`,
        `socket (window):   ${connection.state.value} (failures ${connection.failures.value}, looksOffline ${connection.looksOffline.value})`,
        `socket (app):      ${desktopServerSocket.value === undefined ? "cannot say" : desktopServerSocket.value ? "has the server" : "no server"}`,
        `last probe:        ${probe ? `${probe.ok ? "answered" : "failed"} ${age(probe.at)}${probe.detail ? ` — ${probe.detail}` : ""}` : "none yet"}`,
        `page:              ${globalThis.location?.href ?? "?"}`,
        `agent:             ${globalThis.navigator?.userAgent ?? "?"}`
    ];
}

export async function buildDiagnostics(): Promise<string> {
    const note = bridge();
    // Asked first, because the app's answer fills in two lines of the window's own half.
    const app =
        note?.desktop === true && typeof note.diagnostics === "function"
            ? await note.diagnostics().catch((error: unknown) => {
                  logger.warn("the app could not report on itself", error);
                  return undefined;
              })
            : undefined;

    const lines = [
        `Note diagnostics — ${new Date().toISOString()}`,
        "",
        ...shellReport(),
        `shell build:       ${await shellBuild((app?.shell as { build?: string } | undefined)?.build)}`,
        "",
        "## what this window has seen",
        ...trailLines(),
        ""
    ];
    if (note?.desktop !== true) {
        lines.push("## this app", "Not the desktop app: a browser tab has no local copy and no socket of its own.");
        return lines.join("\n");
    }
    if (typeof note.diagnostics !== "function") {
        // The shell is newer than the app it is running in, which is normal and permanent (ADR 0039).
        lines.push(
            "## this app",
            "This app is older than this shell and cannot report on itself.",
            "Update it under Settings → Desktop app, then copy this again."
        );
        return lines.join("\n");
    }

    if (!app) {
        lines.push("## this app", "The app was asked and did not answer.");
        return lines.join("\n");
    }
    {
        const report = app;
        const recent = report.log?.recent ?? [];
        lines.push(
            "## this app",
            JSON.stringify(
                {
                    app: report.app,
                    server: report.server,
                    origin: report.origin,
                    vpn: report.vpn,
                    gateway: report.gateway,
                    outbox: report.outbox,
                    update: report.update,
                    shell: report.shell
                },
                null,
                2
            ),
            "",
            `## the app's log — last ${Math.min(recent.length, logLines)} of ${recent.length} lines`,
            `file: ${report.log?.file ?? "?"} (keeping ${report.log?.level ?? "?"}; this list keeps everything)`,
            ...recent.slice(-logLines)
        );
    }
    return lines.join("\n");
}
