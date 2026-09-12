import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

/**
 * A temporary directory that goes away with the file that asked for it.
 *
 * Almost every suite in this package needs a directory to be a machine's: a session file, a local
 * store, a shell cache, a snapshot. They made one per test with `mkdtempSync` and removed none of
 * them, and the arithmetic is what makes this a module rather than a note in a review — a run of the
 * desktop tests makes something over a thousand of these, each holding a session file, a PGlite data
 * directory or a few hundred kilobytes of copied documents.
 *
 * Left alone it reached **33,000 directories and 32 GB** of this machine's disk on 2026-09-12, which
 * is not a tidiness problem: nothing else on the box can be built or built for when the disk is full,
 * and the failure appears somewhere entirely unrelated — a Docker build, an installer, a Postgres
 * write — hours after the run that caused it.
 *
 * `afterAll` is registered here, at import, which means **once per test file** rather than once per
 * call: importing a module during a file's collection registers its hooks on that file's root suite,
 * and each file gets its own module graph. So a suite gets the cleanup by using this instead of
 * `mkdtempSync`, and needs no hook of its own.
 */

const made: string[] = [];

/** Makes one, under the system temporary directory, and remembers to remove it. */
export function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of made.splice(0)) {
        try {
            rmSync(dir, { recursive: true, force: true });
        } catch {
            // A directory that cannot be removed is not a test failure — it is one directory of the
            // problem this module exists to stop, and reporting it as a red would hide the real one.
        }
    }
});
