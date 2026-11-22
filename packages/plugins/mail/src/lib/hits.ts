import { batchLoader } from "@note/ui/lib/batch";
import type { HitLocation, HitRowContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The containers behind a page of search hits, fetched together (ADR 0059).
 *
 * A hit carries a title, a path and a snippet — the subject, the mailbox and the words that matched —
 * and not the two things every mail client puts first: **who it is from, and when**. Those are in the
 * message container's config, so the row has to read the container; one `get` per row would be twenty
 * round trips to put one list up, and `batchLoader` collects a tick's worth and asks once.
 *
 * One loader per panel, keyed by the context the shell built for that view, so the loader and
 * everything it remembers go when the view does.
 */
const loaders = new WeakMap<HitRowContext, (id: string) => Promise<Container | undefined>>();

/** One batching loader per hit-row context, so a page of rows asks for its containers in one request. */
export function containerLoader(ctx: HitRowContext): (id: string) => Promise<Container | undefined> {
    let load = loaders.get(ctx);
    if (!load) {
        load = batchLoader<Container>((ids) => ctx.containers.many(ids));
        loaders.set(ctx, load);
    }
    return load;
}

/**
 * Where a mail is, out of the location the shell worked out for the row (ADR 0059).
 *
 * **The account and the mailbox, and not the thread between them.** A message hangs off a thread whose
 * title is its subject, so a faithful breadcrumb would print the subject in the muted line and then
 * again, in full, underneath it. What somebody says about where a mail is, is which account and which
 * folder.
 *
 * The shell's own subtractions have already happened: this is "Personal / INBOX" in the palette and
 * "INBOX" in the account's panel. `showing` is the third one and is this plugin's to make — **the
 * mailbox open in the view right now**. An account is one container holding every folder, so the shell
 * sees a search of the whole account whether the reader has INBOX open or nothing; only the client
 * knows which, and naming the open folder on every row is the same mistake one level down.
 *
 * An upstream hit (ADR 0062) has a synthetic entry for its mailbox, which is deliberate — the row
 * wants a *name*, and where the folder is not a container here that is still the true one.
 */
export function placeOfHit(location: HitLocation, showing?: string): string {
    return location.entries
        .filter((entry) => entry.type === "mail-account" || entry.type === "mail-folder")
        .filter((entry) => entry.id !== showing)
        .map((entry) => entry.title)
        .join(" / ");
}
