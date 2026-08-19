import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import electron from "electron";

/**
 * Runs the desktop app against a checkout.
 *
 * It expects two things to already be true, and says so rather than doing them: the packages are
 * built (`npm run build`), and a Note server is running for it to point at (`npm run dev`). Building
 * from here would mean this script owning a second, slightly different build; starting a server
 * would mean it owning the dev stack, which `scripts/dev.mjs` at the repo root already does — and
 * which has to stay detached from whatever is watching it.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * `ELECTRON_RUN_AS_NODE` is unset on purpose, and it is not paranoia.
 *
 * Some editors — VS Code among them, which is itself an Electron app — export it into the terminals
 * they spawn. With it set, the Electron binary starts as a plain Node process: there is no app, no
 * window, and `import { app } from "electron"` fails with "does not provide an export named 'app'",
 * which reads like an ESM problem and is not one. An hour is the going rate for finding that out.
 */
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, [root], {
    stdio: "inherit",
    env: { ...env, NOTE_DESKTOP_DEV: "1" }
});
child.on("exit", (code) => process.exit(code ?? 0));
