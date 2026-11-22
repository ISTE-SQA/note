import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Sealer } from "./crypto.js";
import type { Logger } from "../logger.js";
import type { PendingEdit } from "./pending-edits.js";

/**
 * What is waiting to be done (ADR 0042).
 *
 * It began as an outbox for **sends** — a mail written on a train — and is now a queue of *calls*,
 * because the same machinery answers the other half of working offline: a container created,
 * renamed, moved or deleted with no server is a request that will be made later, and the only thing
 * that makes it different from a send is what a person is told about it.
 *
 * A person writes a reply with no network and presses Send. The honest answer is not "that failed" —
 * they wrote it, they meant it, and it will go — so the send is written down here and the app answers
 * as though it had been accepted, because it has been: by this machine, which will finish the job.
 *
 * Three properties, and each is the reason for a column:
 *
 * - **Durable.** It survives the window, the process and the machine being closed. A message that
 *   only exists in a tab is a message a tab can lose.
 * - **Ordered, per container.** Two replies to one conversation go out in the order they were
 *   written. Across containers there is no order to keep and none is imposed.
 * - **Exactly once.** Every item carries the `Idempotency-Key` it was queued with, and the platform
 *   remembers what it answered for that key — so a replay interrupted halfway does not send a mail
 *   twice, which is the failure people actually remember.
 */

export type OutboxState = "waiting" | "sending" | "failed";

export interface OutboxItem {
    id: string;
    /** The request, exactly as it would have been made: this is a queue of calls, not of intents. */
    method: string;
    path: string;
    /** The body, sealed at rest like everything else. */
    payload: unknown;
    /** What it is, in words, for the person looking at the queue. */
    label: string;
    /** What it is about, so the queue can be ordered per container and a hit can be shown in place. */
    containerId: string;
    /** `Idempotency-Key`, generated once and reused for every attempt. */
    key: string;
    state: OutboxState;
    attempts: number;
    /** When the person pressed Send — not when it went. The two differ, and the difference is shown. */
    queuedAt: number;
    /** Why it failed, for the one case a person has to be told rather than waited at. */
    failure?: string;
}

/** One queued item, as the window sees it. See {@link Outbox.visible}. */
export interface OutboxView {
    id: string;
    label: string;
    containerId: string;
    method: string;
    path: string;
    state: OutboxState;
    attempts: number;
    queuedAt: number;
    failure?: string;
}

const schema = `
create table if not exists outbox (
    id text primary key,
    method text not null,
    path text not null,
    payload blob not null,
    label text not null,
    container_id text not null,
    key text not null,
    state text not null,
    attempts integer not null default 0,
    queued_at integer not null,
    failure text
) strict;
create index if not exists outbox_order_idx on outbox (container_id, queued_at);
`;

/** What this machine wrote with no server, sealed on disk in order until it is delivered (ADR 0042). */
export class Outbox {
    private readonly db: DatabaseSync;

    constructor(
        file: string,
        private readonly sealer: Sealer,
        private readonly log: Logger
    ) {
        this.db = new DatabaseSync(file);
        this.db.exec("pragma journal_mode = wal");
        this.db.exec(schema);
    }

    close(): void {
        this.db.close();
    }

    /** Writes one down and answers with it, so the caller can tell the window what it is waiting on. */
    add(request: { method: string; path: string; payload: unknown; label: string; containerId: string }): OutboxItem {
        const item: OutboxItem = {
            id: randomUUID(),
            ...request,
            key: randomUUID(),
            state: "waiting",
            attempts: 0,
            queuedAt: Date.now()
        };
        this.db
            .prepare(
                `insert into outbox (id, method, path, payload, label, container_id, key, state, attempts, queued_at)
                 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
                item.id,
                item.method,
                item.path,
                this.sealer.seal(JSON.stringify(request.payload ?? null)),
                item.label,
                item.containerId,
                item.key,
                item.state,
                0,
                item.queuedAt
            );
        this.log.info({ method: item.method, path: item.path }, "queued something to do later");
        return item;
    }

    /** Everything waiting, oldest first — which is the order it goes out in. */
    pending(): OutboxItem[] {
        return this.read("select * from outbox where state != 'failed' order by queued_at asc");
    }

    /**
     * The writes to containers that have not been delivered, by container, oldest first — what the copy
     * lays over the server's description of each until they are (`store/pending-edits.ts`).
     *
     * `PATCH` and `DELETE` of a container itself, and only those: a create has no server row to cover
     * yet, and a plugin call names the room it is about rather than what it changes. A **failed** item
     * is not here — the server refused it, so it is not going to happen, and the server's word stands.
     */
    pendingEdits(): Map<string, PendingEdit[]> {
        const edits = new Map<string, PendingEdit[]>();
        const items = this.read(
            `select * from outbox
              where state != 'failed' and method in ('PATCH', 'DELETE') and path = '/api/containers/' || container_id
              order by queued_at asc`
        );
        for (const item of items) {
            const list = edits.get(item.containerId) ?? [];
            list.push({ method: item.method as PendingEdit["method"], payload: item.payload });
            edits.set(item.containerId, list);
        }
        return edits;
    }

    /**
     * The queued file uploads (ADR 0227): every `PUT` of a blob's bytes still here, failed ones too,
     * without opening a single payload.
     *
     * Asked on every plugin call the origin forwards and every time the copy's limit is enforced, so
     * it reads three plain columns rather than unsealing the queue — which is empty, or nearly, almost
     * always, and must cost nothing then.
     */
    uploads(): { id: string; path: string; containerId: string; state: OutboxState }[] {
        const rows = this.db
            .prepare(
                `select id, path, container_id, state from outbox
                  where method = 'PUT' and path like '/api/blobs/%/content%'
                  order by queued_at asc`
            )
            .all() as { id: string; path: string; container_id: string; state: OutboxState }[];
        return rows.map((row) => ({ id: row.id, path: row.path, containerId: row.container_id, state: row.state }));
    }

    all(): OutboxItem[] {
        return this.read("select * from outbox order by queued_at asc");
    }

    /**
     * The queue as the **window** should see it.
     *
     * `label` is the whole reason this exists. It has been a column since the outbox was written —
     * "New document", "Rename", "Delete Q3 summary", "Message" — and what went over IPC was
     * {@link all}, from which the settings panel read a field called `action` that no row has ever
     * had. Every line under "Waiting to send" therefore began with nothing at all: a queue whose
     * entire purpose is to say what it is holding said only when it was written.
     *
     * The request goes with it, because a queue of calls is what this is and "what will it do" is
     * answered exactly by a method and a path. The **payload does not**: it is the content of
     * somebody's message, it can be large, and nothing in the window reads it.
     */
    visible(): OutboxView[] {
        return this.all().map((item) => ({
            id: item.id,
            label: item.label,
            containerId: item.containerId,
            method: item.method,
            path: item.path,
            state: item.state,
            attempts: item.attempts,
            queuedAt: item.queuedAt,
            ...(item.failure && { failure: item.failure })
        }));
    }

    count(): { waiting: number; failed: number } {
        const rows = this.db.prepare("select state, count(*) as n from outbox group by state").all() as {
            state: string;
            n: number;
        }[];
        const of = (state: string): number => rows.find((row) => row.state === state)?.n ?? 0;
        return { waiting: of("waiting") + of("sending"), failed: of("failed") };
    }

    /**
     * Everything, gone.
     *
     * For a change of server, and for nothing else. A queued call names a container and an action on
     * one instance — `POST /api/plugins/dev.note.rocketchat/rpc` with a message in it — and the
     * courier posts whatever is waiting to whichever server is configured *when it drains*. So a queue
     * carried across a change is this machine sending somebody's message to a room on a different
     * instance, under an account that happens to answer there.
     */
    clear(): void {
        const { changes } = this.db.prepare("delete from outbox").run();
        this.log.info({ removed: Number(changes) }, "emptied the outbox");
    }

    /** Gone, because it was sent — or because a person threw it away. */
    remove(id: string): void {
        this.db.prepare("delete from outbox where id = ?").run(id);
    }

    /**
     * Stopped trying, with a reason.
     *
     * Used only for a refusal the server is not going to change its mind about — a room that is gone,
     * a message it rejected. A network that is down is not a failure, it is a wait, and an item that
     * was merely not sent yet stays `waiting` however many times it has been tried.
     */
    fail(id: string, failure: string): void {
        this.db.prepare("update outbox set state = 'failed', failure = ? where id = ?").run(failure, id);
    }

    attempted(id: string): void {
        this.db.prepare("update outbox set attempts = attempts + 1 where id = ?").run(id);
    }

    /** Puts a failed item back in the queue, for the person who wants to try it again themselves. */
    retry(id: string): void {
        this.db.prepare("update outbox set state = 'waiting', failure = null where id = ?").run(id);
    }

    private read(sql: string): OutboxItem[] {
        const rows = this.db.prepare(sql).all() as unknown as {
            id: string;
            method: string;
            path: string;
            payload: Uint8Array;
            label: string;
            container_id: string;
            key: string;
            state: OutboxState;
            attempts: number;
            queued_at: number;
            failure: string | null;
        }[];
        return rows.flatMap((row) => {
            let payload: unknown;
            try {
                payload = JSON.parse(this.sealer.openText(Buffer.from(row.payload))) as unknown;
            } catch (error) {
                // A payload that will not open cannot be sent and cannot be shown. Dropping the row
                // is the only honest option; leaving it would be a queue with something unsendable
                // at the front of it for ever.
                this.log.warn({ err: error, id: row.id }, "an outbox item could not be read; dropping it");
                this.remove(row.id);
                return [];
            }
            return [
                {
                    id: row.id,
                    method: row.method,
                    path: row.path,
                    label: row.label,
                    containerId: row.container_id,
                    payload,
                    key: row.key,
                    state: row.state,
                    attempts: row.attempts,
                    queuedAt: row.queued_at,
                    ...(row.failure && { failure: row.failure })
                }
            ];
        });
    }
}
