import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Where `note-tunnel` is, if it is here at all.
 *
 * It is an ordinary executable beside the app rather than something inside the asar, because it has
 * to be executed: an archive member has no path the operating system can spawn. `scripts/tunnel.mjs`
 * builds it and `electron-builder.yml` copies the one for the platform being packaged.
 *
 * Returning undefined is a supported answer, and the app runs without a VPN — a build made before the
 * Go toolchain was available, or for a platform this was never built for, should start and say the
 * VPN is unavailable rather than fail to start.
 */
export function tunnelBinary(packaged: boolean, resourcesPath: string): string | undefined {
    const name = process.platform === "win32" ? "note-tunnel.exe" : "note-tunnel";
    const candidate = packaged
        ? join(resourcesPath, "tunnel", name)
        : join(import.meta.dirname, "..", "..", "tunnel", "bin", buildTarget(), name);
    return existsSync(candidate) ? candidate : undefined;
}

/** The directory name the build script writes into, in electron-builder's spelling of a platform. */
export function buildTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
    const os = platform === "win32" ? "win" : platform === "darwin" ? "mac" : "linux";
    return `${os}-${arch}`;
}
