/**
 * The SDK never picks a logging library for its host. A plugin service already has one — on our own
 * eight services the process's console, through {@link consoleLogger} which each one calls explicitly,
 * whatever the third party chose on theirs — so the SDK takes the four methods it needs and defaults
 * to silence. Logging to `console` uninvited is not an option here (see the repo's `no-console`
 * rule): a library that wrote to stdout on its own would corrupt hosts that use stdout as a protocol.
 */
export interface Logger {
    debug(message: string, ...args: unknown[]): void;
    info(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
    error(message: string, ...args: unknown[]): void;
}

const ignore = (): void => {};

export const silentLogger: Logger = {
    debug: ignore,
    info: ignore,
    warn: ignore,
    error: ignore
};

/**
 * A warning said once per state rather than once per pass.
 *
 * A mirror's pass runs every thirty seconds or every minute, over every container of its type, and
 * a container that cannot be mirrored — a server nobody has given an address yet — has the same
 * thing wrong with it on every one of them. Logged each time, that was **99% of the development
 * log**: 360,000 identical lines from 274 unconfigured chat servers the end-to-end suite leaves
 * behind, about 550 a minute, and nothing else in the log to be found between them.
 *
 * The line itself is worth having — it is the only answer to "why is this server not syncing?" — so
 * it is said when a container first gets into that state and again only if the reason changes.
 * {@link clear} is called when the container is healthy again, so a server that is later broken
 * again is reported again.
 */
export class WarnOnce {
    private readonly said = new Map<string, string>();

    constructor(private readonly logger: Logger) {}

    warn(key: string, message: string): void {
        if (this.said.get(key) === message) {
            return;
        }
        this.said.set(key, message);
        this.logger.warn(message);
    }

    clear(key: string): void {
        this.said.delete(key);
    }
}
