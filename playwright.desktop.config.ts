import { defineConfig } from "@playwright/test";

/**
 * The desktop suite.
 *
 * **A second configuration, not a second project in the first one**, for one reason that matters: the
 * browser suite starts and owns a whole stack, and deletes the fixtures it finds. This one attaches
 * to a server that is already running and touches no data — it launches the application, answers the
 * question a fresh installation asks, and checks that what comes back is the product. Mixing the two
 * would mean the desktop tests inheriting a global setup that wipes containers, which is a great deal
 * of blast radius for "does the window open".
 *
 * It needs a Note server reachable at `NOTE_URL` (`npm run dev` provides one) and the packages built.
 */
export default defineConfig({
    testDir: "./e2e-desktop",
    fullyParallel: false,
    // One at a time: the application takes a single-instance lock, so two would be one plus a process
    // that hands its window over and exits.
    workers: 1,
    timeout: 60_000,
    reporter: process.env.CI ? "line" : [["list"]],
    use: {
        trace: "retain-on-failure"
    }
});
