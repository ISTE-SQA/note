/**
 * The gate the API client puts housekeeping requests through. A module of its own because it knows
 * nothing about requests: it bounds how many pieces of any async work run at once.
 */

/** A counting semaphore: at most `limit` of the functions given to {@link run} are running at once. */
export class Gate {
    private running = 0;
    private readonly waiting: (() => void)[] = [];

    constructor(private readonly limit: number) {}

    async run<T>(work: () => Promise<T>): Promise<T> {
        if (this.running >= this.limit) {
            await new Promise<void>((resolve) => this.waiting.push(resolve));
        } else {
            this.running += 1;
        }
        try {
            return await work();
        } finally {
            const next = this.waiting.shift();
            if (next) {
                next();
            } else {
                this.running -= 1;
            }
        }
    }
}
