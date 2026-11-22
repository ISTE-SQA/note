import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { dirname } from "node:path";

/**
 * What another app shared into this one, between Android's share sheet and the shell's dialog.
 *
 * Android hands an activity text and `content://` streams; neither is something a page can read. So
 * the Kotlin side copies each stream into the app's cache, one directory per share, and tells this
 * process what it copied (`share` on stdin). This keeps the list until the shell has placed the share
 * or given up on it (`share-done`), serves each file on the origin at `/__native/share/<id>/<n>` — the
 * only paths it serves, so the page can read the files it was given and nothing else under the
 * app's data — and deletes the directory when it is done.
 *
 * Held here rather than pushed straight at the page because the page may not be there yet: a share is
 * very often what *starts* the app, and the shell asks for what is waiting (`shares`) once it has
 * booted, as well as being told (`note:share`) when one arrives while it is open.
 */

interface SharedFile {
    path: string;
    name: string;
    type: string;
    size: number;
}

export interface Share {
    id: string;
    text?: string;
    subject?: string;
    files: SharedFile[];
}

const shares = new Map<string, Share>();

function clean(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() ? value : undefined;
}

/** A share as the app sent it, checked; `undefined` for one with nothing in it. */
export function receiveShare(raw: unknown): Share | undefined {
    const input = (raw ?? {}) as Record<string, unknown>;
    const id = clean(input.id);
    if (!id) {
        return undefined;
    }
    const files = (Array.isArray(input.files) ? input.files : []).flatMap((file): SharedFile[] => {
        const entry = (file ?? {}) as Record<string, unknown>;
        const path = clean(entry.path);
        return path
            ? [
                  {
                      path,
                      name: clean(entry.name) ?? "shared file",
                      type: clean(entry.type) ?? "application/octet-stream",
                      size: typeof entry.size === "number" ? entry.size : 0
                  }
              ]
            : [];
    });
    const share: Share = { id, text: clean(input.text), subject: clean(input.subject), files };
    if (!share.text && !share.subject && files.length === 0) {
        return undefined;
    }
    shares.set(id, share);
    return share;
}

/** What the shell sees: the files as URLs on this origin, never as paths on the phone. */
export function listShares(): unknown[] {
    return [...shares.values()].map((share) => ({
        id: share.id,
        ...(share.text && { text: share.text }),
        ...(share.subject && { subject: share.subject }),
        files: share.files.map((file, index) => ({
            name: file.name,
            type: file.type,
            size: file.size,
            url: `/__native/share/${encodeURIComponent(share.id)}/${index}`
        }))
    }));
}

/** The shell has placed a share: forgotten here, and the folder its files were copied into removed. */
export async function finishShare(id: unknown): Promise<void> {
    const share = typeof id === "string" ? shares.get(id) : undefined;
    if (!share) {
        return;
    }
    shares.delete(share.id);
    // One directory per share, made by the app for exactly these files.
    const folders = new Set(share.files.map((file) => dirname(file.path)));
    await Promise.all(
        // best-effort: the folder is under the app's cache directory, which Android clears when it needs room.
        [...folders].map((folder) => rm(folder, { recursive: true, force: true }).catch(() => undefined))
    );
}

/** `GET /__native/share/<id>/<n>`; `false` for any other path. */
export async function serveShare(pathname: string, response: ServerResponse): Promise<boolean> {
    const match = /^\/__native\/share\/([^/]+)\/(\d+)$/.exec(pathname);
    if (!match) {
        return false;
    }
    const file = shares.get(decodeURIComponent(match[1]!))?.files[Number(match[2])];
    const size = file
        ? await stat(file.path).then(
              (info) => info.size,
              () => undefined
          )
        : undefined;
    if (!file || size === undefined) {
        response.writeHead(404, { "cache-control": "no-store" });
        response.end();
        return true;
    }
    response.writeHead(200, {
        "content-type": file.type,
        "content-length": String(size),
        "cache-control": "no-store"
    });
    createReadStream(file.path).pipe(response);
    return true;
}
