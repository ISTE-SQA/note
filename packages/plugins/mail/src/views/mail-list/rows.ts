import { maybeContainer, type ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { readDraft } from "../../lib/draft";
import { readMessage, senderLabel, text, whenLabel, type MessageInfo } from "../../lib/config";
import { isFiled, readSummary, summarise, type ThreadSummary } from "../../lib/thread";

/**
 * A folder's rows (`MailList.vue`): what one row is, and how each of the four shapes a folder's child
 * can take — a link, a draft, a message, a conversation — is described into one.
 *
 * A module of its own because describing is everything the list knows about mail and nothing it knows
 * about scrolling or paging: given a container, the row it draws, and the one read ahead that keeps a
 * page of them from costing a request each.
 */

/** One row of the list: a conversation, or a mail filed here through a link. */
export interface Row {
    /**
     * The container this row *is*: the mail, or the link standing in for one filed in another folder.
     * Distinct from {@link Row.container} only for a link, and it is what the row is keyed by.
     */
    id: string;
    /** The container this row is about: a conversation, or what a link in this folder points at. */
    container: Container;
    /**
     * What a **reference** to this row points at — the conversation, not the message (ADR 0027).
     *
     * Dragging a mail into a project folder is a request to keep an eye on the exchange, and a
     * pointer at one message of it stops being that the moment somebody answers. It is the same
     * container `openThread` (MailList.vue) lands on, which is the rule: what you drag is what you would open.
     */
    reference: string;
    /** True when the folder holds a pointer rather than the mail — see `openThread` (MailList.vue). */
    linked: boolean;
    subject: string;
    from: string;
    /**
     * Who the mail was addressed to, as the mail says — bare addresses, which is all the mirror keeps
     * of a recipient (there is no `toName` to go with `fromName`).
     *
     * Drawn instead of {@link Row.from} in `Sent` and `Drafts`, where the sender is this account on
     * every row and therefore tells the reader nothing. Empty when it is not known, which for a
     * conversation means a summary written before it carried recipients.
     */
    to: string[];
    info: MessageInfo | undefined;
    preview: string;
    when: string;
    /** The full date, for the title attribute: the row shows "Tue 09:14" and this says which Tuesday. */
    fullWhen: string;
    at: number;
    unread: boolean;
    /** An unsent reply is waiting here — in this conversation, or as a mail on its own. */
    draft: boolean;
    /** For a draft row: the service is sending it, or gave up on it (`service/courier.ts`). */
    pending?: "sending" | "failed";
    count: number;
}

/**
 * What describing a row reads: the tab's containers, and whether this folder names the person a mail
 * is with rather than who it is from (`namesRecipient` in `MailList.vue`) — asked each time, because
 * the answer arrives after the listing has started.
 */
export interface RowSource {
    readonly containers: ContainerContext["containers"];
    namesRecipient(): boolean;
}

/** A row for one child of the folder, whichever of the four shapes it is. */
export async function describe(source: RowSource, child: Container): Promise<Row | undefined> {
    if (child.type === "mail-message") {
        return describeMessage(child);
    }
    if (child.type === "mail-draft") {
        return describeDraft(child);
    }
    if (child.type === "mail-thread") {
        // Its mail is listed one row each, through the links the mirror files for every mail in the
        // folder it arrived in (`FILED_VERSION`) — so the conversation itself is not a row as well.
        // One holding nothing but a draft has no mail to be listed by, and stays.
        const summary = readSummary(child);
        if (isFiled(child) && (summary === undefined || summary.count > 0)) {
            return undefined;
        }
        return await describeThread(source, child);
    }
    return child.type === "link" ? await describeLink(source, child) : undefined;
}

/**
 * A mail this folder points at rather than holds (ADR 0027): the reply filed into its conversation,
 * the draft being written inside one.
 *
 * Drawn as whatever it points at — a link has no sender, no date and no preview of its own, and a
 * `Sent` folder listing the word "link" forty times would be a folder that had forgotten what it was
 * for. The cost is one read per link, which is why the mirror links to the **message** and not to its
 * conversation: a folder is a record of what the server put in it, and a `Sent` whose rows were
 * conversations would show you the last thing the *other* person said.
 *
 * What the link *records* is the conversation it points into (`fileHere`), so opening one of these
 * rows and filing a reference from it are both about the exchange, and neither costs a second read.
 *
 * A link that will not resolve is dropped rather than drawn as a broken row. The platform deletes a
 * link whose target is purged, so the state this covers is a target the reader may not see — and the
 * honest thing to show for a mail you are not allowed to read is nothing.
 */
async function describeLink(source: RowSource, link: Container): Promise<Row | undefined> {
    if (!link.linkTo) {
        return undefined;
    }
    try {
        // Never itself a link: the platform collapses a chain to what it ends at when the link is
        // made, so one hop is all there ever is.
        //
        // Asked for with `maybeContainer`, because a link is the one row here that points *out* of
        // what the reader was given: a Drafts folder is full of links to conversations in other
        // folders, and somebody who was shared the folder alone (ADR 0112) may read none of them.
        // The row is dropped either way; this drops it without a 404 in the console.
        //
        // The conversation is read beside it for one number: the row is drawn as the mail that
        // arrived here, but the badge counts the exchange it belongs to. Drawn from the message
        // alone, every reply that landed in INBOX to something you started in Sent said "one mail",
        // while opening it showed the whole thread.
        const conversationId = text(link, "conversation");
        const [target, conversation] = await Promise.all([
            maybeContainer(source.containers, link.linkTo),
            conversationId ? maybeContainer(source.containers, conversationId) : undefined
        ]);
        const row = target ? await describe(source, target) : undefined;
        if (!row) {
            return undefined;
        }
        // Only for a mail: a link to a draft is the draft, and counts as one whatever it answers.
        const summary = target?.type === "mail-message" && conversation ? readSummary(conversation) : undefined;
        return {
            ...row,
            id: link.id,
            linked: true,
            reference: conversationId || row.reference,
            count: summary?.count ?? row.count,
            // The reply being written in this exchange, which the conversation's own row used to say.
            draft: row.draft || (summary?.drafts ?? 0) > 0
        };
    } catch {
        return undefined;
    }
}

/**
 * An unsent mail sitting in the folder itself: a new message to somebody there is no conversation
 * with yet. It costs no request either — a draft's recipients and subject are its own config — and it
 * is listed with everything else rather than in a "Drafts" corner of its own, because it is a mail in
 * this folder that happens not to have left.
 */
function describeDraft(container: Container): Row {
    const fields = readDraft(container);
    return {
        id: container.id,
        container,
        // An unsent mail is the thing itself: there is no conversation to point at that is any more
        // what somebody filing it means than the draft they are writing.
        reference: container.id,
        linked: false,
        subject: fields.subject || container.title,
        // An unsent mail has no sender to name — it has not been sent by anybody yet — so who it is
        // *for* is the only answer either column can give, and both give it.
        from: fields.to.join(", "),
        to: fields.to,
        info: undefined,
        preview: "",
        // A draft has no date worth showing — it is not an event — so it sorts by when it was last
        // touched, which puts the one being written at the top where it was left.
        when: whenLabel(container.updatedAt),
        fullWhen: container.updatedAt ? new Date(container.updatedAt).toLocaleString() : "",
        at: Date.parse(container.updatedAt) || 0,
        unread: false,
        draft: true,
        ...(fields.sending?.state === "failed"
            ? { pending: "failed" as const }
            : fields.sending
              ? { pending: "sending" as const }
              : {}),
        count: 1
    };
}

/**
 * One message, drawn as a row — which in a folder listing is only ever what a **link** points at
 * (ADR 0027): the reply you sent, filed into the conversation it answers and pointed at from `Sent`.
 * Everything the row needs is in the container's own `config`, so it costs no request at all.
 *
 * `reference` is the message rather than the conversation holding it, and the link overrides it with
 * what the mirror recorded there. Reading the parent from here would be a guess about a container
 * this function has not seen.
 */
function describeMessage(container: Container): Row {
    const info = readMessage(container);
    return {
        id: container.id,
        container,
        reference: container.id,
        linked: false,
        subject: container.title,
        from: senderLabel(info),
        to: info.to,
        info,
        preview: info.preview,
        when: whenLabel(info.date),
        fullWhen: info.date ? new Date(info.date).toLocaleString() : "",
        at: Date.parse(info.date) || 0,
        unread: !info.seen,
        draft: false,
        count: 1
    };
}

/**
 * A conversation, summarised by its most recent message.
 *
 * **From the conversation's own `config` when it has one** (ADR 0027). Every mail is a thread now, so
 * listing each one to find out who it is from would be a request per row — a hundred and one for a
 * hundred mails, which is exactly the cost the mirror stores a message's `preview` and `seen` to
 * avoid. The mirror keeps the same answer one level up as it files each mail.
 *
 * The listing is the fallback, not the path — for the conversation whose summary could not be
 * written (the mirror logs that failure and carries on, because a mail that arrived is worth more
 * than a tidy row). Drawing such a row blank would hide a mail that is really there.
 */
async function describeThread(source: RowSource, thread: Container): Promise<Row> {
    const stored = readSummary(thread);
    if (stored) {
        return rowFor(thread, await answering(source, stored));
    }
    const page = await source.containers.children(thread.id, { limit: 200 });
    return rowFor(thread, summarise(page.items));
}

/**
 * The stored summary, with the recipients read back where this folder needs them and it has none.
 *
 * `ThreadSummary.latest` gained `to` after most summaries in any real mailbox were written, and a
 * summary is only rewritten when something happens in the conversation. So without this, `Sent` on an
 * established account goes on drawing the fallback — the account's own address, on every row — until
 * the mirror happens to touch each thread, which for an exchange that ended in March is never. The
 * change would be invisible exactly where it was asked for.
 *
 * One `get` of the one message the row is already drawn from, not a listing of the conversation: the
 * summary names it. That is the cost `Sent` already pays per row for the links in it (`describeLink`),
 * and it is bounded twice over — only in the two folders that name a recipient, and only for a summary
 * written before they did, so it stops happening as the mirror catches up. A message that answers with
 * no recipients at all is left alone rather than re-read on every pass.
 */
async function answering(source: RowSource, summary: ThreadSummary): Promise<ThreadSummary> {
    const latest = summary.latest;
    if (!source.namesRecipient() || !latest || latest.to.length > 0) {
        return summary;
    }
    const message = await maybeContainer(source.containers, latest.id);
    const to = message ? readMessage(message).to : [];
    return to.length > 0 ? { ...summary, latest: { ...latest, to } } : summary;
}

/** One conversation's row, out of the summary — however that summary was arrived at. */
function rowFor(thread: Container, summary: ThreadSummary): Row {
    const latest = summary.latest;
    // Enough of a message for the avatar and the sender line, which is all a row draws of one.
    const info: MessageInfo | undefined = latest
        ? {
              ...readMessage(thread),
              from: latest.from,
              fromName: latest.fromName,
              to: latest.to,
              date: latest.date,
              preview: latest.preview,
              seen: !summary.unread
          }
        : undefined;
    return {
        id: thread.id,
        container: thread,
        reference: thread.id,
        linked: false,
        subject: thread.title,
        from: info ? senderLabel(info) : "",
        to: latest?.to ?? [],
        info,
        preview: latest?.preview ?? "",
        when: latest ? whenLabel(latest.date) : "",
        fullWhen: latest?.date ? new Date(latest.date).toLocaleString() : "",
        at: latest ? Date.parse(latest.date) || 0 : 0,
        unread: summary.unread,
        draft: summary.drafts > 0,
        count: summary.count
    };
}

/**
 * Every container a page's rows will read besides their own, in one request.
 *
 * Since every mail is filed into its folder through a link (`FILED_VERSION`), nearly every row is a
 * {@link describeLink}, and each of those asked for its mail and its conversation on its own: opening
 * a folder of three hundred mails was **103 requests and 147 KB** before the first row was drawn, six
 * seconds of it in a browser. `many` answers from the tab's memory for what it has already seen, so
 * asking for the page's worth up front turns every per-row read after it into a lookup.
 *
 * A failure here is not the page's: the rows ask again one at a time, which is what they did before.
 */
export async function readAhead(source: RowSource, items: readonly Container[]): Promise<void> {
    const ids = new Set<string>();
    for (const child of items) {
        if (child.type === "link" && child.linkTo) {
            ids.add(child.linkTo);
            const conversation = text(child, "conversation");
            if (conversation) {
                ids.add(conversation);
            }
        } else if (child.type === "mail-thread" && source.namesRecipient()) {
            // What `answering` reads for a summary written before it named the recipients.
            const latest = readSummary(child)?.latest;
            if (latest && latest.to.length === 0) {
                ids.add(latest.id);
            }
        }
    }
    if (ids.size > 0) {
        // best-effort: a warm-up; each row asks again for itself.
        await source.containers.many([...ids]).catch(() => undefined);
    }
}
