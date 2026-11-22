import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import type { MailMirror } from "./mirror.js";

/**
 * What every part of the mail service is handed by `main.ts`.
 *
 * A module of its own because the attachment rules, the sending path, the remote images and the
 * handlers all need the same few things, and `main.ts` is the only place any of them is made: there is
 * one platform client, one logger and one mirror per process — the mirror holds the per-account lock
 * that keeps two passes from overlapping, so a second one would be a second lock.
 */
export interface MailContext {
    /** The platform client — `service.client`, read when a call needs it rather than when this is made. */
    readonly client: PluginServiceClient;
    readonly logger: Logger;
    /** The platform's address, for reading an attachment's bytes directly. */
    readonly baseUrl: string;
    /** This service's token, for the same read. */
    readonly token: string;
    /** The one mirror of the process, made on first use. */
    mirror(): MailMirror;
}
