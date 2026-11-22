/**
 * The order the mirror's work runs in, per server: a queue of turns in two lanes, for everything that
 * writes messages, and plain lines for the work that writes none.
 *
 * A module of its own because it is the mirror's one piece of scheduling, and knows nothing about what
 * a turn does.
 */

/** Which end of a server's queue a turn joins; see `ChatMirror.queues`. */
export type Lane = "now" | "later";

/** One server's queue: whether a turn is running, the turns waiting in each lane, and who waits for it to empty. */
export interface ServerQueue {
    busy: boolean;
    now: (() => Promise<void>)[];
    later: (() => Promise<void>)[];
    /** Told when the queue next has nothing running and nothing waiting. */
    drained: (() => void)[];
}

/**
 * Everything that writes messages for one server, one turn at a time.
 *
 * Two things ask for messages — a pass and a reader opening or scrolling a room — and they must not
 * be in the same room at the same time. Both read "what is already stored", decide what is missing
 * and create it, so overlapping them stores the same page twice: a hundred and forty messages
 * mirrored as three hundred, which is what this looked like before the queue existed.
 *
 * **Two lanes, because one made messages minutes late** (ADR 0069). A message the socket announced
 * waited behind whatever was queued, and what was queued could be a pass asking about every person
 * at ten requests a minute, or a whole room's history. `now` is somebody waiting: an event, a room
 * being opened, a search hit. `later` is a pass and the first pages it queues, a turn per room so
 * that a message waits for one room's read and not for all of them. A turn is never interrupted.
 */
export class ServerQueues {
    private readonly queues = new Map<string, ServerQueue>();

    /** This server's queue, once anything has been queued on it. */
    get(serverId: string): ServerQueue | undefined {
        return this.queues.get(serverId);
    }

    /** Runs `work` alone among this server's turns, after the `now` turns queued before it. */
    serialize<T>(serverId: string, work: () => Promise<T>, lane: Lane = "now"): Promise<T> {
        const queue = this.queues.get(serverId) ?? { busy: false, now: [], later: [], drained: [] };
        this.queues.set(serverId, queue);
        return new Promise<T>((resolve, reject) => {
            queue[lane].push(() => Promise.resolve().then(work).then(resolve, reject));
            this.nextTurn(queue);
        });
    }

    private nextTurn(queue: ServerQueue): void {
        if (queue.busy) {
            return;
        }
        const turn = queue.now.shift() ?? queue.later.shift();
        if (!turn) {
            for (const done of queue.drained.splice(0)) {
                done();
            }
            return;
        }
        queue.busy = true;
        void turn().finally(() => {
            queue.busy = false;
            this.nextTurn(queue);
        });
    }
}

/** Runs `work` after what is already in this line for this server, whether that succeeded or not. */
export function inLine<T>(line: Map<string, Promise<unknown>>, serverId: string, work: () => Promise<T>): Promise<T> {
    const previous = line.get(serverId) ?? Promise.resolve();
    const next = previous.then(work, work);
    line.set(
        serverId,
        // The caller holds `next` and sees its failure; the line only keeps the order.
        next.catch(() => undefined)
    );
    return next;
}
