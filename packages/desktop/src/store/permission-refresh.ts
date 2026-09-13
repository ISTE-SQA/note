import { CONTENTS_LIMIT, containerSchema, url, type Container } from "@note/protocol";
import type { Logger } from "../logger.js";

/**
 * A share changed, and what this copy holds beneath it is read again (ADR 0158).
 *
 * ### The gap
 *
 * `permission` is on every row and belongs to the reader, and the copy answers it offline straight out
 * of the row (`model.ts`: remembering, never deciding). A grant is not a row, so a share given,
 * widened or narrowed moved nothing the copy could hear: the container push re-sends a row only when
 * its `rev` moves. Someone given `edit` on a folder went on seeing it read-only offline, and someone
 * narrowed to `view` went on being offered edits the server would refuse on the way back.
 *
 * ### What the server now says, and why it is enough
 *
 * The platform moves the `rev` of the container the grant is **on** — that one row, not its subtree
 * (the rev trigger moves `updated_at` too, and sharing a home directory must not mark every page in
 * it modified). So the copy is sent that row again, with this reader's new level.
 *
 * One row carries the whole answer because a level is the strongest grant anywhere on the chain above
 * a container: if this reader's level on the granted container did not change, no level beneath it
 * did either; and if it did, the containers beneath it are exactly the ones that may have moved. That
 * is the signal this listens for — a pushed row whose level differs from the one held — and what it
 * does is ask for the rows beneath it again, through the same batched read the shell uses, so every
 * answer goes through the platform's own guard.
 *
 * ### What it does not do
 *
 * It does not forget a row the batch leaves out. Absent from that answer means "not readable any
 * more", which is a withdrawn share — and that already has its own path (`Backfill`, ADR 0125), one
 * that can tell a withdrawal from a request that simply failed. A refresh that cannot reach the server
 * stops; the next level change asks again.
 */

export interface PermissionRefreshOptions {
    /** The level held for each of these ids, for the rows held in full. `ContainerModel.permissions`. */
    held(ids: readonly string[]): Promise<Map<string, string | null>>;
    /** A container and everything this copy holds beneath it. `Projection.descendants`. */
    descendants(containerId: string): Promise<string[]>;
    /** A `GET` to the server that keeps nothing. `LocalOrigin.peek`; `undefined` when there is no way to ask. */
    fetch(path: string): Promise<{ status: number; body: Buffer } | undefined>;
    /** Rows written as the server described them. `Projection.apply`. */
    apply(containers: readonly Container[]): Promise<void>;
    log: Logger;
}

export class PermissionRefresh {
    /** Refreshes run one after another: two grant changes in a row are one subtree read twice, not at once. */
    private running: Promise<void> = Promise.resolve();

    constructor(private readonly options: PermissionRefreshOptions) {}

    /**
     * Which of these incoming rows carry a level different from the one this copy holds.
     *
     * Asked **before** the rows are written, because afterwards there is nothing left to compare. A row
     * this copy does not hold yet is not a change: it is new, and it arrives with its level.
     */
    async changed(rows: readonly Container[]): Promise<string[]> {
        if (rows.length === 0) {
            return [];
        }
        const held = await this.options.held(rows.map((row) => row.id));
        return rows.filter((row) => held.has(row.id) && held.get(row.id) !== row.permission).map((row) => row.id);
    }

    /** Reads again everything held beneath these containers. Resolves when that refresh has finished. */
    refresh(containerIds: readonly string[]): Promise<void> {
        const next = this.running.then(() => this.read(containerIds));
        this.running = next.catch(() => undefined);
        return next;
    }

    private async read(containerIds: readonly string[]): Promise<void> {
        const beneath = new Set<string>();
        for (const containerId of containerIds) {
            for (const id of await this.options.descendants(containerId)) {
                beneath.add(id);
            }
        }
        // The granted containers themselves came in on the push that started this.
        for (const containerId of containerIds) {
            beneath.delete(containerId);
        }
        const ids = [...beneath];
        let refreshed = 0;
        for (let at = 0; at < ids.length; at += CONTENTS_LIMIT) {
            const chunk = ids.slice(at, at + CONTENTS_LIMIT);
            let answer: { status: number; body: Buffer } | undefined;
            try {
                answer = await this.options.fetch(url("containerBatch", { ids: chunk.join(",") }));
            } catch (error) {
                this.options.log.debug({ err: error }, "could not read a shared subtree again");
                return;
            }
            if (!answer || answer.status !== 200) {
                this.options.log.debug({ status: answer?.status }, "stopped reading a shared subtree again");
                return;
            }
            let items: unknown[];
            try {
                const parsed = JSON.parse(answer.body.toString("utf8")) as { items?: unknown };
                items = Array.isArray(parsed.items) ? parsed.items : [];
            } catch {
                return;
            }
            const rows = items.flatMap((item) => {
                const row = containerSchema.safeParse(item);
                return row.success ? [row.data] : [];
            });
            await this.options.apply(rows);
            refreshed += rows.length;
        }
        if (ids.length > 0) {
            this.options.log.info(
                { containers: containerIds.length, beneath: ids.length, refreshed },
                "a share changed; read what is beneath it again"
            );
        }
    }
}
