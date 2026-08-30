import type { Plugin } from "vite";

/**
 * The minimum desktop app this build of the shell needs.
 *
 * The desktop app fetches the shell from whichever server it is pointed at and caches it, so
 * upgrading a server upgrades every desktop client without anybody reinstalling anything (ADR 0039).
 * That only works while the shell asks for no more of the native side than the installed app has: a
 * build that used a bridge method added last month would, on a client from last year, be a window
 * that fails at load with no way to recover from inside itself.
 *
 * So the build emits this number beside `index.html`, the desktop app reads it before it loads
 * anything, and a shell that needs more than the installer offers is refused in favour of the copy
 * that shipped with it — with a line in settings saying a new installer is available.
 *
 * **Raise it in the same commit that starts using something new from `window.note`**, and raise
 * `nativeContract` in `packages/desktop/src/shell-source.ts` and `contract` in
 * `packages/desktop/preload.cjs` when the desktop app grows that thing. Never lower it, and never
 * reuse a number.
 */
export const shellNativeContract = 2;

export function nativeContract(): Plugin {
    return {
        name: "note:native-contract",
        apply: "build",
        generateBundle() {
            this.emitFile({
                type: "asset",
                fileName: "native-contract.json",
                source: `${JSON.stringify({ contract: shellNativeContract }, null, 2)}\n`
            });
        }
    };
}
