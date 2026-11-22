import { execFile } from "node:child_process";
import type { Logger } from "./logger.js";

/**
 * Whether this computer's connection is metered, asked of the operating system (ADR 0211).
 *
 * Electron has no API for it and neither does Node, but both desktop platforms that have the notion
 * will say, to a program that asks the right component:
 *
 * - **Windows** decides it per connection profile — a phone's hotspot, a mobile broadband dongle, or
 *   anything the person marked "metered connection" in Settings. The Windows Runtime answers
 *   `NetworkCostType`, and PowerShell can reach it without anything installed.
 * - **Linux** has it where NetworkManager runs, which is every desktop distribution: `Metered` on the
 *   manager object is the primary connection's, with a "guess" for what it inferred from the device.
 *
 * macOS has the notion only for an app linked against Network.framework, which this is not, so it
 * answers `null` — cannot say — and the core treats that as not metered.
 *
 * Asked every two minutes. PowerShell is a quarter of a second of somebody's CPU to start, which is
 * fine that rarely and would not be at the socket's pace.
 */

const windowsProbe = [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "[void][Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime];" +
        "$p=[Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile();" +
        "if($p){$p.GetConnectionCost().NetworkCostType}else{'None'}"
];

function run(command: string, args: string[]): Promise<string | undefined> {
    return new Promise((resolve) => {
        execFile(command, args, { timeout: 10_000, windowsHide: true }, (error, stdout) => {
            resolve(error ? undefined : stdout.trim());
        });
    });
}

/** Parses what the platform said; exported for the tests. */
export function parseCost(platform: NodeJS.Platform, output: string | undefined): boolean | null {
    if (output === undefined) {
        return null;
    }
    if (platform === "win32") {
        // Unrestricted and Unknown cost nothing to use; Fixed and Variable are a plan somebody pays for.
        return /^(Fixed|Variable)$/i.test(output) ? true : /^(Unrestricted|Unknown|None)$/i.test(output) ? false : null;
    }
    if (platform === "linux") {
        // `u 1` from busctl: NM_METERED_UNKNOWN 0, YES 1, NO 2, GUESS_YES 3, GUESS_NO 4.
        const value = Number(output.replace(/^u\s+/, ""));
        return value === 1 || value === 3 ? true : value === 2 || value === 4 || value === 0 ? false : null;
    }
    return null;
}

/**
 * Whether the connection this machine is on is metered, by asking the platform. `null` where the
 * platform cannot say.
 */
export async function probeMetered(platform: NodeJS.Platform = process.platform): Promise<boolean | null> {
    if (platform === "win32") {
        return parseCost(platform, await run("powershell.exe", windowsProbe));
    }
    if (platform === "linux") {
        return parseCost(
            platform,
            await run("busctl", [
                "get-property",
                "org.freedesktop.NetworkManager",
                "/org/freedesktop/NetworkManager",
                "org.freedesktop.NetworkManager",
                "Metered"
            ])
        );
    }
    return null;
}

/** Asks now and every two minutes, and says so whenever the answer moves. Returns a stop. */
export function watchNetworkCost(onChange: (metered: boolean | null) => void, log: Logger): () => void {
    let stopped = false;
    const ask = (): void => {
        void probeMetered().then(
            (metered) => {
                if (!stopped) {
                    onChange(metered);
                }
            },
            (error: unknown) => log.debug({ err: error }, "could not ask whether the connection is metered")
        );
    };
    ask();
    const timer = setInterval(ask, 120_000);
    timer.unref?.();
    return () => {
        stopped = true;
        clearInterval(timer);
    };
}
