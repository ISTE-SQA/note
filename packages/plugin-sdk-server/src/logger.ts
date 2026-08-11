/**
 * The SDK never picks a logging library for its host. A plugin service already has one — pino on our
 * own services, whatever the third party chose on theirs — so the SDK takes the four methods it needs
 * and defaults to silence. `console` is not an option here (see the repo's `no-console` rule), and a
 * library that logged to stdout uninvited would corrupt hosts that use stdout as a protocol.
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
