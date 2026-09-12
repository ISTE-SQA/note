/**
 * The minimum desktop app this build of the shell needs.
 *
 * The desktop app fetches the shell from whichever server it is pointed at and caches it, so
 * upgrading a server upgrades every desktop client without anybody reinstalling anything (ADR 0039).
 * That only works while the shell asks for no more of the native side than the installed app has: a
 * build that used a bridge method added last month would, on a client from last year, be a window
 * that fails at load with no way to recover from inside itself.
 *
 * So the build emits this number beside `index.html` — see `packages/client/native-contract.ts`,
 * the Vite plugin that does the emitting — the desktop app reads it before it loads anything, and a
 * shell that needs more than the installer offers is refused in favour of the copy that shipped with
 * it, with a line in settings saying a new installer is available.
 *
 * **Raise it in the same commit that starts using something new from `window.note`**, and raise
 * `nativeContract` in `packages/desktop/src/shell-source.ts` and `contract` in
 * `packages/desktop/preload.cjs` when the desktop app grows that thing. Never lower it, and never
 * reuse a number.
 *
 * **3 is the 1.0.0 floor** (ADR 0130), and it is the one raise that added no bridge method. The
 * shell had six branches carrying apps too old for a field they read — an absent `discovered`, an
 * app that could not copy plugin code — and 1.0.0 dropped them, which is only safe if no such app
 * can load this shell. Asking for 3 is what makes that true: every 0.x app declared 2 or less, and
 * is refused in favour of the build it shipped with, with a line in settings saying so. Lowering the
 * number instead would have done the opposite — the comparison is "needs more than I have".
 *
 * **The app is on 4, and this is still 3, deliberately** (ADR 0151). 4 added the operating system's
 * notifications to the bridge, and the shell reaches for them with `typeof note.notify === "function"`
 * rather than by asking for the number. Raising it would refuse *this whole shell* to every 1.0.x app
 * installed today — they would keep their bundled build and stop receiving every other change from
 * the server — in exchange for a toast. So the rule at the top has a companion: raise it when the
 * shell cannot work without the new thing, and feature-detect when it can.
 *
 * It lives *here*, in `src/`, rather than beside the plugin that emits it, because the shell imports
 * it too — and the plugin's module is a build-time one that reads the output directory off the disk.
 * While the number lived there, importing it from a component pulled `node:crypto`, `node:fs` and
 * `node:path` into the browser graph: Vite externalises those in dev, so evaluating the module threw
 * "Module node:crypto has been externalized" and took the whole chunk down with it. A production
 * build tree-shook the offending imports away and looked perfectly well, which is what made it a
 * development-only failure of the sign-in screen rather than something anybody caught in CI.
 */
export const shellNativeContract = 3;
