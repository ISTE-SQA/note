import { config as loadEnv } from "dotenv";
import { defineConfig } from "@playwright/test";

/**
 * The offline suite: the desktop app's local copy, driven by a real browser against the real shell.
 *
 * **A third configuration, and deliberately not part of either of the others.** The browser suite
 * owns a whole stack and deletes the fixtures it finds; the desktop suite launches Electron, which on
 * a machine with no OS keyring is constructed with no local copy at all and so can reach none of
 * this. What is left is the arrangement in `e2e-offline/harness.ts`: the real `LocalOrigin` with a
 * real `LocalStore`, serving `packages/client/dist`, with a throwaway proxy in front of the API that
 * the tests close in order to be offline.
 *
 * It needs the dev stack running (`npm run dev`), for the API and for the built shell that stack is
 * already producing. It creates its fixtures through the API and deletes them again, and it never
 * touches the layout or the `Tests` directory the browser suite owns.
 *
 * Serial, and one worker: each test closes and reopens the proxy the whole harness shares, so two at
 * once would be one test taking the other's network away.
 */

loadEnv({ quiet: true });

export default defineConfig({
    testDir: "./e2e-offline",
    fullyParallel: false,
    workers: 1,
    timeout: 90_000,
    reporter: process.env.CI ? "line" : [["list"]],
    use: {
        trace: "retain-on-failure"
    }
});
