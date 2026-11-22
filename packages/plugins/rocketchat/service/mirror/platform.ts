import { sameConfig } from "@note/plugin-sdk-server";
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { configOf, type BlobSafety, type Container } from "@note/protocol";
import { trustsFiles, type ChatAccountSettings, type ChatSource } from "../source.js";

/**
 * What every part of the RocketChat mirror shares about the platform it writes into: the client and
 * logger it writes through, how it reaches a server's account, how a container's config is read back,
 * and whether a write would change anything at all.
 *
 * A module of its own because every other part of `mirror/` needs these and none of them owns them.
 */

/** What the parts of the mirror read and write through: the platform's client and the service's logger. */
export interface MirrorIo {
    client: PluginServiceClient;
    logger: Logger;
}

/**
 * How a part of the mirror reaches a server's account: the server container and its settings, read back
 * (`ChatMirror.accountOf`), and a session opened with them (`ChatMirror.connect`) that the caller closes.
 */
export interface AccountAccess {
    accountOf(serverId: string): Promise<{ server: Container; settings: ChatAccountSettings }>;
    connect(settings: ChatAccountSettings): ChatSource;
}

/** A string a container's config holds under `key`, or undefined when it holds anything else there. */
export function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

/**
 * What a file from this server is stored as (§3.4). The platform's rule is `unsafe` for whatever a
 * mirror brings in; the account's `trustFiles` setting is how a person says this server is not that.
 */
export function fileSafety(server: Container): BlobSafety {
    return trustsFiles(configOf(server)) ? "safe" : "unsafe";
}

/**
 * Whether a patch would move either of the source's dates, so a pass that learnt nothing writes
 * nothing (ADR 0184).
 *
 * The same rule `same` applies to configuration, one level out: this mirror runs a listing pass every
 * fifteen minutes over every room, and a patch that rewrites a date to the value it already holds is
 * a revision, a change frame and a reindex per room per pass.
 */
export function datesMoved(
    container: Container,
    dates: { sourceCreatedAt?: string; sourceUpdatedAt?: string }
): boolean {
    const differs = (was: string | null, now: string | undefined): boolean =>
        now !== undefined && (was === null || Date.parse(was) !== Date.parse(now));
    return (
        differs(container.sourceCreatedAt, dates.sourceCreatedAt) ||
        differs(container.sourceUpdatedAt, dates.sourceUpdatedAt)
    );
}

/**
 * Whether two configs say the same thing, so a pass that changed nothing writes nothing.
 *
 * `sameConfig` and not `JSON.stringify`, because the left side has been through Postgres `jsonb` and
 * come back with its keys in a different order — see the note on `sameConfig` itself.
 */
export function same(left: unknown, right: unknown): boolean {
    return sameConfig(left, right);
}
