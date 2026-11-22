import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { app, copy } from "./state.js";

/**
 * Where each account's copy lives on disk (ADR 0112): one directory per account under `local/accounts`,
 * the copy made before copies were per account taken over by the first account to sign in, and the
 * other accounts' copies counted and, on a change of server, removed.
 *
 * A module of its own because it is the only part of the core that walks the copies' directories
 * rather than opening one.
 */

/** Where one account's copy lives: its own directory, so that opening one never touches another. */
export function copyDirectory(userData: string, accountId: string): string {
    return join(userData, "local", "accounts", accountId);
}

/**
 * A copy made before copies belonged to accounts (ADR 0112) sat directly in `local/`. It was that
 * account's all along — there was only ever one — so the first account to sign in after the change
 * takes it over, by moving the files rather than reading them back. Once, and only into a directory
 * that does not exist yet: a second account arriving later finds nothing to adopt and starts empty.
 */
export function adoptLegacyCopy(userData: string, target: string): void {
    const local = join(userData, "local");
    if (existsSync(target) || !existsSync(local)) {
        return;
    }
    const entries = readdirSync(local).filter((entry) => entry !== "accounts");
    if (!entries.some((entry) => /^(store|outbox)\.sqlite|^index\.pglite/.test(entry))) {
        return;
    }
    mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const entry of entries) {
        try {
            renameSync(join(local, entry), join(target, entry));
        } catch (error) {
            app.log.warn({ err: error, entry }, "could not move part of the older local copy into the account's");
        }
    }
    app.log.info({ target, entries: entries.length }, "adopted the local copy made before copies were per account");
}

/**
 * Throws away every account's copy but the open one.
 *
 * Only on a change of server. A copy belongs to an account and holds one *instance's* rows, and
 * nothing in its directory name says which instance — so a copy made against the old server would be
 * opened as the new server's copy the next time that person signs in here. The open account's own
 * copy is not touched here: it is emptied in place, because it is open.
 */
export function removeOtherCopies(userData: string): void {
    const accounts = join(userData, "local", "accounts");
    let entries: string[];
    try {
        entries = readdirSync(accounts);
    } catch {
        return;
    }
    for (const entry of entries) {
        if (entry === copy.copyAccount?.id) {
            continue;
        }
        try {
            rmSync(join(accounts, entry), { recursive: true, force: true, maxRetries: 3 });
            app.log.info({ account: entry }, "removed another account's copy of the server this app has left");
        } catch (error) {
            app.log.warn({ err: error, account: entry }, "could not remove another account's copy");
        }
    }
}

/** How many accounts other than the open one keep a copy on this machine. They are kept, closed. */
export function otherCopies(userData: string): number {
    try {
        return readdirSync(join(userData, "local", "accounts")).filter((entry) => entry !== copy.copyAccount?.id)
            .length;
    } catch {
        return 0;
    }
}
