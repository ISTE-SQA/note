import type { DraftIndex } from "../drafts.js";
import type { MirrorDeps } from "../mirror.js";
import type { MailFiler } from "./filing.js";

/**
 * What every part of a mirror pass works through, made once by `MailMirror` and handed to the modules
 * of `mirror/`.
 *
 * A module of its own because none of those parts owns it: the deps, the one filer, the drafts index
 * and the per-account lock all belong to the mirror, and there is one of each per mirror.
 */
export interface MirrorContext {
    /** The mirror's own deps — the platform client, the log, and how a mail server is reached. */
    readonly deps: MirrorDeps;
    /** The one writer that files mail into conversations and takes it out again. */
    readonly filer: MailFiler;
    /** The drafts folder and its links (`MailMirror.drafts`). */
    readonly drafts: DraftIndex;
    /** `MailMirror.exclusive`: `work` once the account is free, holding the account until it has finished. */
    readonly exclusive: <T>(accountId: string, work: () => Promise<T>) => Promise<T>;
}
