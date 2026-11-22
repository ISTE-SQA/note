import { join } from "node:path";
import { Snapshots, UnreadableSnapshot } from "../store/snapshot.js";
import { restore, type RestoreProgress } from "../sync/restore.js";
import { app, copy } from "./state.js";

/**
 * The copy's survival kit (ADR 0045): a snapshot written out, a snapshot checked, and a snapshot read
 * back and pushed into a fresh installation — with the progress of a restore that is running.
 *
 * A module of its own because it is the one path that takes a directory from the person, and the
 * restore it runs is long enough to need its own state.
 */

/** What a restore that is running has done so far, so the settings panel can draw a bar (ADR 0045). */
let restoring: RestoreProgress | undefined;

/** A copy of what the running restore has done so far, or `null` when none is running. */
export function restoreReport(): RestoreProgress | null {
    return restoring ? { ...restoring } : null;
}

/**
 * Writing the copy out, reading it back, and pushing it into a fresh installation (ADR 0045).
 *
 * All three ask the operating system for a directory rather than taking a path from the page: a
 * renderer that could name a filesystem path is a renderer that can write anywhere this process
 * can, and the shell has no business knowing where anything is.
 */
export async function survival(command: unknown): Promise<unknown> {
    if (!copy.snapshots || !copy.store) {
        return { ok: false, message: "This machine keeps no copy to work with." };
    }
    const request = (command ?? {}) as { action?: string; rootId?: string };

    if (request.action === "check") {
        return { ok: true, check: await copy.snapshots.check() };
    }

    if (request.action === "snapshot") {
        const chosen = await app.host.chooseDirectory("snapshot");
        if (!chosen) {
            return { ok: true, cancelled: true };
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        return { ok: true, snapshot: await copy.snapshots.write(join(chosen, `note-snapshot-${stamp}`)) };
    }

    if (request.action === "restore") {
        return restoreSnapshot(request.rootId);
    }

    return { ok: false, message: "Unknown request." };
}

/**
 * Pushes a snapshot the person picks into the server this app is signed in to, under `rootId`,
 * after absorbing its documents into this machine's peer (ADR 0045). Called by `survival` only once
 * it has checked there is a copy, so `snapshots` is set.
 */
async function restoreSnapshot(rootId: string | undefined): Promise<unknown> {
    const chosen = await app.host.chooseDirectory("restore");
    if (!chosen) {
        return { ok: true, cancelled: true };
    }
    const token = copy.gateway?.token;
    const server = app.session?.serverUrl();
    if (!token || !server || !rootId) {
        // The shell knows which root it is signed into; this process does not, and guessing
        // would put somebody's whole instance in the wrong place.
        return { ok: false, message: "Sign in to the server you are restoring into first." };
    }
    /*
     * A folder that is not a snapshot is refused, in a sentence.
     *
     * "Restore this" on the wrong directory is a likely mistake — the parent of the one that
     * was meant, most often — and reading one is three files that must all be there. Left to
     * throw, the renderer's own catch reported it as "The desktop app did not answer", which
     * names neither what happened nor what to do about it.
     */
    let read: ReturnType<typeof Snapshots.read>;
    try {
        read = Snapshots.read(chosen);
    } catch (error) {
        return refuseUnreadableSnapshot(error, chosen);
    }
    /*
     * The documents, into this machine's peer, **before** anything is pushed (ADR 0045).
     *
     * `onRestored` below hands each container to the peer and the peer sends what the server
     * is missing — so what is not in the peer is not restored. On the machine that wrote the
     * snapshot everything already is; on a machine that has only the directory — a
     * reinstall, a new laptop, an external drive, which is the case this whole feature is
     * for — this is the only thing that puts it there. Without it a restore reported every
     * container created and every document lost, and said nothing about it.
     */
    const absorbed = copy.snapshots!.absorb(chosen);
    restoring = { created: 0, skipped: 0, files: 0, inherited: 0, failed: [], total: read.containers.length };
    const progress = await restore({
        serverUrl: server,
        token,
        containers: read.containers,
        blobs: read.blobs,
        account: read.account,
        rootId,
        log: app.log,
        // Every container that now exists gets its document pushed by the ordinary peer
        // machinery: subscribe, be told what the server has, send the difference (ADR 0042).
        onRestored: (containerId) => copy.gateway?.adopt(containerId),
        // Read back off the `note:offline` answer the settings panel already polls, so a push
        // that takes an hour is visibly a thing that is happening. A bridge method would have
        // cost a raised `nativeContract`, which is a new installer for everybody.
        onProgress: (current) => {
            restoring = { ...current };
        }
    });
    restoring = undefined;
    return {
        ok: true,
        restore: {
            ...progress,
            documents: absorbed.documents,
            damaged: [...read.damaged, ...absorbed.unreadable]
        }
    };
}

/** The answer for a folder `Snapshots.read` threw on, logged: the snapshot's own words, or which folder to pick. */
function refuseUnreadableSnapshot(error: unknown, chosen: string): { ok: false; message: string } {
    app.log.warn({ err: error, directory: chosen }, "that folder could not be read");
    return {
        ok: false,
        // A snapshot this app is too old to read already says so in words; anything else
        // is a folder that is not one, and the useful answer is which folder to pick.
        message:
            error instanceof UnreadableSnapshot
                ? error.message
                : "That folder is not a snapshot. Choose the one a snapshot was written into."
    };
}
