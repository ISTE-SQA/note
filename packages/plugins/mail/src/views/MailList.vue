<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger
} from "@note/ui/context-menu";
import { ScrollArea } from "@note/ui/scroll-area";
import { noClickThrough } from "@note/ui/lib/click-through";
import MailAvatar from "../components/MailAvatar.vue";
import { startMailDrag } from "../lib/drag";
import { ownAddress, readDraft } from "../lib/draft";
import {
    partyAvatar,
    partyLabel,
    readMessage,
    senderLabel,
    text,
    whenLabel,
    type MessageInfo,
    type RowParty
} from "../lib/config";
import { isFiled, readSummary, summarise, type ThreadSummary } from "../lib/thread";
import { queueMessage, registerNavigator, showInThread, type MailTarget } from "../lib/navigators";
import { roleOf, type FolderRole } from "../lib/folders";
import { settleOwed } from "../lib/read";
import { emptyFolder, fromMenu, moveLabel, moveMail, movesFor } from "../lib/moves";
import { maybeContainer, traceOpen } from "@note/plugin-api";
import type { ContainerContext, SearchScope } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";

/**
 * A folder, as the searchable list §7.6 asks for: one row per conversation, newest activity first.
 *
 * A row is a conversation, because that is what a folder holds (`mirror.ts`, ADR 0027). One line of
 * who, what and when, whether the conversation is one mail or fifteen — the only difference the
 * reader sees is the count badge, which is the honest one: it appears exactly when there is more than
 * one message.
 *
 * A row is drawn from `config` — sender, date, preview, whether anything is unread — which is why the
 * mirror writes those, on the message *and* on the conversation above it. Reading the bodies to draw
 * a list would mean opening every mail in the folder to show you that they exist, and listing every
 * conversation would mean a request per row for the same reason one level up.
 *
 * **A row can also be a link** (ADR 0027). A conversation belongs to the account rather than to a
 * folder, so the reply you sent lives in the thread it answers and `Sent` holds a pointer to it. The
 * row is drawn from what the link points at, because that is what the folder is a record of; only the
 * opening differs, and only in that it lands in the conversation rather than on the mail alone.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /**
     * The folder to list, when this list is a column of something bigger — the account view hands it
     * one and draws the rail beside it. Absent when the folder *is* the view, which is what opening a
     * folder from the tree does, and then the container this instance was mounted for is the answer.
     */
    folderId?: string;
}>();

interface Row {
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
     * container {@link openThread} lands on, which is the rule: what you drag is what you would open.
     */
    reference: string;
    /** True when the folder holds a pointer rather than the mail — see {@link openThread}. */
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

const rows = shallowRef<Row[]>([]);
const loading = ref(true);
const failure = ref("");
/** True while pages are still arriving, so a partial list never looks like a complete one. */
const filling = ref(false);
/**
 * Which listing is the current one. Folders are clicked faster than a large one pages, and the loser
 * of that race must not append its rows to the winner's.
 */
let listing = 0;
/** Where the next page starts, or nothing when this listing has reached the end of the folder. */
let after: string | undefined;
/** How many pages the current listing has taken, so a quiet reload comes back the same length. */
let taken = 0;
/**
 * How much one page is.
 *
 * Two hundred rather than the server's five hundred maximum, because a page is now what the first
 * screen waits for rather than a fifth of a walk: a link row costs a read of what it points at, so a
 * page is as expensive as the pointers in it and a folder opens at the speed of its first one.
 */
const pageSize = 200;
const refreshing = ref(false);
const checkedAt = ref<number>();

/** The folder being listed: the one the account view handed over, or the one this view is. */
const folderId = computed(() => props.folderId ?? props.ctx.containerId);

/** Trash and Junk are emptied from their own header (ADR 0164); which folder this is, once read. */
const folderRole = ref<FolderRole>();
/**
 * This account's own address, so a folder of our own mail can strike us out of a row and name the
 * other party instead ({@link otherThan}). One read of the account per folder, and empty until it
 * answers — which strikes nobody out, so the first paint of `Sent` is a sender's name for a moment
 * rather than a blank column.
 */
const myAddress = ref("");
/**
 * Which read of the folder is the current one. Folders are clicked faster than two requests answer,
 * and the loser of that race must not leave its role and its address on the winner's list.
 */
let folderRead = 0;
/**
 * The same two facts as something a listing can **wait** for.
 *
 * Which folder this is decides what a row says, so a page described before the answer arrives is a
 * page of wrong rows — and the listing starts on mount while this is still two requests away. The
 * promise is per folder and never rejects: a folder that cannot be read leaves the role unset, which
 * every reader here already treats as "an ordinary folder".
 */
let folderReady: Promise<void> = Promise.resolve();
/** What the folder is called, for where back leads from a conversation read on its own. */
const folderTitle = ref("");
watch(
    folderId,
    (id) => {
        const attempt = (folderRead += 1);
        folderReady = (async () => {
            const folder = await props.ctx.containers.get(id).catch(() => undefined);
            const address = folder ? await ownAddress(props.ctx, folder).catch(() => "") : "";
            if (attempt !== folderRead) {
                return;
            }
            folderRole.value = folder ? roleOf(folder) : undefined;
            folderTitle.value = folder?.title ?? "";
            myAddress.value = address;
        })();
    },
    { immediate: true }
);

/**
 * Whether this folder names the person a mail is **with** rather than the person it is from.
 *
 * `Sent` and `Drafts` hold our own mail, so a sender column there is this account's own name on every
 * row — forty rows saying the one thing the reader already knows. Every other folder keeps the sender,
 * which is the useful half there.
 */
const namesRecipient = computed(() => folderRole.value === "sent" || folderRole.value === "drafts");

/** The people on a row, as `lib/config` wants them: the answers live there so they can be tested. */
function party(row: Row): RowParty {
    return { from: row.from, sender: row.info?.from ?? "", to: row.to };
}

/** The row's first column: the sender, or the other party in a folder of our own mail. */
function labelFor(row: Row): string {
    return namesRecipient.value ? partyLabel(party(row), myAddress.value) : row.from;
}

/** The circle beside it, of whoever that column names. */
function avatarFor(row: Row): Pick<MessageInfo, "from" | "fromName"> | undefined {
    return namesRecipient.value ? (partyAvatar(party(row), myAddress.value) ?? row.info) : row.info;
}
const emptying = ref(false);

async function emptyThisFolder(): Promise<void> {
    emptying.value = true;
    try {
        if (await emptyFolder(props.ctx, folderId.value, folderRole.value)) {
            await load();
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        emptying.value = false;
    }
}

/**
 * What this view is *doing* — what was typed into the filter, which conversation is open beside the
 * list, how far down it was scrolled — kept in the view rather than in this component (`ctx.view`).
 *
 * The shell rebuilds a container's instance whenever the shape of the layout tree changes around it:
 * splitting a pane is enough, and so is dragging the tab into another pane. None of that is a change
 * to *this* view, and before this the mail you were reading closed itself because a window was
 * rearranged somewhere else on the screen.
 *
 * **Keyed by the folder** when there is one to key by. Inside the account view this component is
 * rebuilt every time the rail moves, and one shared `selected` would mean coming back to the inbox
 * with the reader still pointed at something in `Sent`. Per folder, each one remembers where you were
 * — which is what makes the rail feel like places rather than like a filter.
 */
const scope = (name: string): string => (props.folderId ? `${props.folderId}:${name}` : name);

const filter = props.ctx.view.ref(scope("filter"), "");
const selected = props.ctx.view.ref<string | undefined>(scope("selected"), undefined);
/** The row that was clicked to open what is beside the list — see {@link isReading}. */
const selectedRow = props.ctx.view.ref<string | undefined>(scope("selectedRow"), undefined);
/** The subject of what is open beside the list, for the reader's header when it is not a row here. */
const selectedSubject = props.ctx.view.ref(scope("selectedSubject"), "");
/** The list's scroll offset. Written as it scrolls, applied once the rows are on screen. */
const scrollTop = props.ctx.view.ref(scope("scrollTop"), 0);
/** How wide the list is with a conversation open beside it, in pixels — dragged by the separator. */
const listWidth = props.ctx.view.ref("listWidth", 384);
/**
 * A row somebody asked to see, written from **outside** this component (ADR 0028).
 *
 * A search hit under a mail account opens the client and is resolved to a folder and a row there; the
 * account view writes it here and switches the rail, and this list — which may be one it has only
 * just mounted — takes it and scrolls to it. View state rather than a prop because the account is not
 * this component's parent for long enough to hand it one: the list is keyed by the folder, so
 * switching to another one destroys and rebuilds it.
 *
 * **One-shot.** Cleared by whoever acts on it, so asking twice for the same row scrolls twice rather
 * than once — which is what somebody clicking the same hit again is asking for.
 */
const revealed = props.ctx.view.ref<string | undefined>(scope("reveal"), undefined);

/**
 * The rows this list is showing, which since the filter moved to the platform is simply what it
 * answered with.
 *
 * It used to filter the rows in hand on subject, sender **and** preview. That searched the whole
 * folder only because the whole folder was in memory; with pages taken as they are scrolled to, the
 * same code would search the part somebody had already seen and quietly miss the rest — a search
 * that is wrong in a way nothing on screen would say. The platform's `query` is complete instead,
 * and narrower: it matches the subject and the people on the row — sender and recipients, which the
 * manifest names as `filterFields` — but not the preview.
 */
const shown = computed(() => rows.value);

/**
 * The rows in the DOM: the ones the reader can see, and a screenful either side of them.
 *
 * **A window, not a prefix.** This used to draw the first hundred rows and add a hundred more as the
 * reader neared the end, which meant a folder somebody had scrolled through held every row they had
 * passed — and that the scrollbar measured what had been drawn rather than the folder, so it grew
 * shorter the further down you went, and a jump to a mail thousands back rendered every row above it
 * to get there. Mail rows are a fixed height, so the honest version is cheap: keep a screenful in the
 * DOM, and stand two spacers of the right height either side of it. The scroller is then exactly as
 * tall as the folder is, from the first paint, whatever is drawn.
 */
const overscan = 12;
/** The height of one row **including the line between two**, measured rather than assumed. */
const rowHeight = ref(44);
/** The scroller's own height, watched: a pane can be dragged to any size at any time. */
const viewportHeight = ref(0);
const first = computed(() =>
    Math.min(Math.max(0, Math.floor(scrollTop.value / rowHeight.value) - overscan), Math.max(0, shown.value.length - 1))
);
const windowSize = computed(() => Math.ceil(viewportHeight.value / rowHeight.value) + overscan * 2);
const drawn = computed(() => shown.value.slice(first.value, first.value + windowSize.value));
/** The rows above the window, as height. Nothing to draw, and the scrollbar still knows about them. */
const padTop = computed(() => first.value * rowHeight.value);
const padBottom = computed(() =>
    Math.max(0, (shown.value.length - first.value - drawn.value.length) * rowHeight.value)
);

/**
 * A different filter is a different listing — on the server, over the whole folder — and it starts
 * at its top.
 *
 * Debounced, because it is a request now rather than a pass over an array: without this every
 * keystroke of "invoice" lists the folder, and the answers race each other back (`listing` decides
 * that race, so the list would be right and the requests wasted).
 */
let filterPending: ReturnType<typeof setTimeout> | undefined;
watch(filter, () => {
    if (listEl.value) {
        listEl.value.scrollTop = 0;
    }
    scrollTop.value = 0;
    clearTimeout(filterPending);
    filterPending = setTimeout(() => void load(), 200);
});
onBeforeUnmount(() => clearTimeout(filterPending));

/**
 * One row's height, taken from two of them.
 *
 * The distance between two rows' tops rather than one row's box: the rows are separated by a border
 * rather than a gap, and a window built on a height that is one pixel short drifts by a row every
 * hundred. It is a **container query** that decides whether a row is one line or two
 * (`.mail-rows`), so this is measured again whenever the list is resized rather than read once.
 */
function measureRow(): void {
    const items = rowsEl.value?.querySelectorAll<HTMLElement>("li[data-row-item]");
    if (!items || items.length < 2) {
        return;
    }
    /*
     * `getBoundingClientRect`, not `offsetTop`: a row is 103.5 pixels tall at this font size, and
     * the integer version of that alternates between 103 and 104 depending on which two rows were
     * measured. Every flip is a "the rows changed height" as far as the correction below is
     * concerned, and re-scaling the offset by 104/103 a few times a second walks the reader down
     * their own mailbox.
     */
    const height = items[1]!.getBoundingClientRect().top - items[0]!.getBoundingClientRect().top;
    if (height <= 0 || Math.abs(height - rowHeight.value) < 0.5) {
        return;
    }
    /*
     * **The row stays where it is, not the offset.**
     *
     * A scroll offset is a number of pixels, and the moment a row is a different height it names a
     * different conversation: opening the reader beside the list narrows it enough for the rows to
     * become two lines, which more than doubles them — so a reader eight hundred rows down was
     * dropped somewhere else entirely by the act of clicking one. Keeping the row that was at the
     * top of the window is what a person means by "where they were".
     */
    const viewport = listEl.value;
    const at = viewport ? viewport.scrollTop / rowHeight.value : 0;
    rowHeight.value = height;
    if (viewport && at > 0) {
        viewport.scrollTop = at * height;
        scrollTop.value = viewport.scrollTop;
    }
}

// Measured after the rows are in the DOM, and again whenever what is drawn changes: the first
// measurement of an empty list is a guess, and the guess is what the window would be built on.
watch(
    () => drawn.value.length,
    () => void nextTick().then(measureRow)
);

/**
 * Puts row `at` in the middle of the list, whether or not it is currently drawn.
 *
 * Arithmetic rather than `scrollIntoView` — that walks every scroller between the row and the page,
 * which moves the shell under its own tab strip to bring a mail into view — and arithmetic rather
 * than `centreIn` (`@note/ui/lib/reveal`), because with a window there is no element to centre on:
 * the row somebody asked for is a *number* until the offset that would draw it has been set.
 */
function scrollToIndex(at: number): void {
    const viewport = listEl.value;
    if (!viewport || at < 0) {
        return;
    }
    const middle = at * rowHeight.value - Math.max(0, (viewport.clientHeight - rowHeight.value) / 2);
    viewport.scrollTop = Math.max(0, middle);
    scrollTop.value = viewport.scrollTop;
}

/** A row for one child of the folder, whichever of the four shapes it is. */
async function describe(child: Container): Promise<Row | undefined> {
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
        return await describeThread(child);
    }
    return child.type === "link" ? await describeLink(child) : undefined;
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
async function describeLink(link: Container): Promise<Row | undefined> {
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
            maybeContainer(props.ctx.containers, link.linkTo),
            conversationId ? maybeContainer(props.ctx.containers, conversationId) : undefined
        ]);
        const row = target ? await describe(target) : undefined;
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
async function describeThread(thread: Container): Promise<Row> {
    const stored = readSummary(thread);
    if (stored) {
        return rowFor(thread, await answering(stored));
    }
    const page = await props.ctx.containers.children(thread.id, { limit: 200 });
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
async function answering(summary: ThreadSummary): Promise<ThreadSummary> {
    const latest = summary.latest;
    if (!namesRecipient.value || !latest || latest.to.length > 0) {
        return summary;
    }
    const message = await maybeContainer(props.ctx.containers, latest.id);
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
 * The folder, listed in the order it is read in — by the platform, a page at a time.
 *
 * **The server orders it** (`sort: "updated"`, newest first), and that is the change this whole file
 * turns on. The rows used to be ordered here: every page was appended and the list re-sorted, so the
 * first page drew immediately and then jumped as the second arrived with mail newer than what was
 * already on screen — a folder of three thousand conversations shuffled itself under the reader for
 * as long as it took to list all of it. The platform sorts a level by the *shown* dates (ADR 0184),
 * which for a mailbox is when each mail was said, so its order and this list's are the same order —
 * and the first page is the answer rather than a fifth of it.
 *
 * Which is what makes the rest of it lazy: the next page is taken when the window nears the end of
 * what is loaded ({@link fillViewport}), so opening a folder costs one request, not one per five
 * hundred conversations in it. A folder is no longer read whole to be shown at all.
 *
 * **The filter is the platform's too** — `query` narrows the level on the server, over every
 * conversation rather than over the pages that happen to be in hand. It matches the subject, the
 * sender and the recipients (the manifest's `filterFields`); the search in the shell (Ctrl+K, scoped
 * to this folder) is the one that reads bodies, and it asks the mail server itself.
 *
 * `quiet` for a reload nobody asked for — one the mirror or a read receipt set off. Without it the
 * list puts up "Loading…" in place of itself and comes back at the top, which is the right thing when
 * somebody has just opened the folder and a jarring one when they have just clicked a mail in it. It
 * also comes back **as long as it was**: a quiet reload of a list somebody has scrolled a long way
 * into would otherwise leave them past the end of it.
 */
async function load(options: { quiet?: boolean } = {}): Promise<void> {
    if (!options.quiet) {
        loading.value = true;
    }
    failure.value = "";
    const mine = ++listing;
    const wanted = options.quiet ? Math.max(1, taken) : 1;
    const collected: Row[] = [];
    let cursor: string | undefined;
    try {
        // Which folder this is decides what every row says, and the listing starts on mount while that
        // is still two requests away. Waited for here rather than guarded at each row, because a page
        // described before the answer arrives is a page that has to be described again.
        await folderReady;
        for (let page = 0; page < wanted; page += 1) {
            const got = await fetchPage(cursor);
            if (mine !== listing) {
                // A newer listing has started — a folder was clicked while this one was paging. Its
                // rows are the ones on screen and this answer is for a question nobody is asking.
                return;
            }
            collected.push(...got.rows);
            cursor = got.after;
            /*
             * A quiet reload swaps the rows in once, when it has as many pages as the list had. Put up
             * page by page, the list was one page long for the moment in between: the browser clamped
             * the offset of anybody further down to the end of that page, and every mail arriving in
             * the folder threw the reader a few thousand pixels up.
             */
            if (!options.quiet || !cursor || page === wanted - 1) {
                rows.value = [...collected];
            }
            if (page === 0) {
                loading.value = false;
                if (!options.quiet) {
                    void follow();
                    // A reveal is a scroll of its own, and the two must not both run: putting the list
                    // back where it was and then jumping somewhere else is one jump too many, in that
                    // order.
                    void (revealed.value ? showRevealed() : restoreScroll());
                }
            }
            if (!cursor) {
                break;
            }
        }
        after = cursor;
        taken = Math.max(1, wanted);
        if (options.quiet) {
            void follow();
        }
        await fillViewport();
    } catch (error) {
        if (mine === listing) {
            failure.value = error instanceof Error ? error.message : String(error);
        }
    } finally {
        if (mine === listing) {
            loading.value = false;
            filling.value = false;
        }
    }
}

/** One page of the folder, described into rows. The cursor for the next one comes back with them. */
async function fetchPage(cursor: string | undefined): Promise<{ rows: Row[]; after: string | undefined }> {
    const needle = filter.value.trim();
    const page = await props.ctx.containers.children(folderId.value, {
        limit: pageSize,
        // Newest first, as a mailbox is read — and the same order the local copy answers in, so the
        // desktop app lists a folder from disk exactly as the platform would (ADR 0135).
        sort: "updated",
        dir: "desc",
        ...(needle ? { query: needle } : {}),
        ...(cursor ? { after: cursor } : {})
    });
    await readAhead(page.items);
    const described = await Promise.all(page.items.map((child) => describe(child)));
    return { rows: described.filter((row): row is Row => row !== undefined), after: page.nextCursor ?? undefined };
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
async function readAhead(items: readonly Container[]): Promise<void> {
    const ids = new Set<string>();
    for (const child of items) {
        if (child.type === "link" && child.linkTo) {
            ids.add(child.linkTo);
            const conversation = text(child, "conversation");
            if (conversation) {
                ids.add(conversation);
            }
        } else if (child.type === "mail-thread" && namesRecipient.value) {
            // What `answering` reads for a summary written before it named the recipients.
            const latest = readSummary(child)?.latest;
            if (latest && latest.to.length === 0) {
                ids.add(latest.id);
            }
        }
    }
    if (ids.size > 0) {
        await props.ctx.containers.many([...ids]).catch(() => undefined);
    }
}

/** The next page, appended. Nothing when the folder has ended or a page is already in flight. */
async function loadMore(): Promise<void> {
    if (!after || filling.value) {
        return;
    }
    filling.value = true;
    const mine = listing;
    try {
        const got = await fetchPage(after);
        if (mine !== listing) {
            return;
        }
        rows.value = [...rows.value, ...got.rows];
        after = got.after;
        taken += 1;
    } catch (error) {
        if (mine === listing) {
            failure.value = error instanceof Error ? error.message : String(error);
            // Not tried again on its own: the cursor is kept, so scrolling asks once more rather than
            // a failed page turning into a request per scroll event.
            after = undefined;
        }
    } finally {
        if (mine === listing) {
            filling.value = false;
        }
    }
}

/**
 * Pages until the window has rows to draw, or the folder ends.
 *
 * The window is a slice of what is loaded, so "scrolled past the end of the pages in hand" has to
 * mean "take another page" — and on a tall screen, or after the pane is dragged taller, the *first*
 * page can be shorter than the window as well.
 */
async function fillViewport(): Promise<void> {
    for (let guard = 0; guard < 40; guard += 1) {
        if (!after || rows.value.length >= first.value + windowSize.value + overscan) {
            return;
        }
        await loadMore();
        await nextTick();
    }
}

/**
 * Listing the folder again, quietly, once — for a burst of reasons to.
 *
 * What a change to the folder's structure asks for (below). Quiet, because nobody asked for it: the list is already on screen, and putting "Loading…" in front
 * of it and jumping to the top would be the visible half of a refresh whose whole point is not to be.
 */
let relistPending: ReturnType<typeof setTimeout> | undefined;
function relistSoon(): void {
    clearTimeout(relistPending);
    relistPending = setTimeout(() => void load({ quiet: true }), 200);
}
onBeforeUnmount(() => clearTimeout(relistPending));

/**
 * One row, drawn again — for a change that cannot have altered *which* rows there are.
 *
 * Which is nearly all of them: a mail being marked read, a reply landing in a conversation already
 * listed, a thread renamed. Re-listing the folder for those costs a listing per conversation in it
 * (a thread's row is summarised from its messages) and puts the list back at the top; this costs one
 * request and moves nothing. It is what the list does when you click a mail in it.
 *
 * A row that has gone is left alone rather than removed. Its disappearance is a change to the folder,
 * and the folder's own reload is what answers for it.
 */
async function refreshRow(containerId: string): Promise<void> {
    const existing = rows.value.find((row) => row.container.id === containerId);
    if (!existing) {
        return;
    }
    try {
        const container = await props.ctx.containers.get(containerId);
        const described = await describe(container);
        if (!described) {
            return;
        }
        // The row keeps its own identity: for a link, that is the link's id and not the mail's, and
        // re-describing the target must not turn the row into the thing it points at — nor into a
        // reference to it, which is the link's own record and not the target's.
        // Nor into a mail on its own: a link's badge and draft mark are its conversation's.
        const replacement = {
            ...described,
            id: existing.id,
            linked: existing.linked,
            reference: existing.reference,
            ...(existing.linked ? { count: existing.count, draft: existing.draft } : {})
        };
        rows.value = rows.value.map((row) => (row.container.id === containerId ? replacement : row));
    } catch {
        // Gone, or no longer readable. The row stays as it was until the folder is listed again,
        // which is better than a hole in the list and much better than an error over one line of it.
    }
}

/**
 * A conversation filed in this folder changed, and it is not a row here: its mail is, through links.
 *
 * Which is what reading a mail does — the message is marked seen, and the mirror rewrites the summary
 * on its conversation, whose parent is the folder. That used to count as "something else in the
 * folder" and list the folder again: a 14 KB page, and every row described again, for each mail
 * opened. The platform has already pushed the conversation's new row into this tab by the time the
 * change is announced, so the `get` is a lookup, and what the rows draw from it — the count and the
 * draft mark — is redrawn in place.
 *
 * Only when the conversation would now be a row of its own (it lost its last mail, or was never
 * filed) does *which* rows there are change, and only then is the folder listed again.
 */
async function conversationChanged(id: string): Promise<void> {
    try {
        const thread = await props.ctx.containers.get(id);
        if (thread.type !== "mail-thread" || (await describe(thread)) !== undefined) {
            relistSoon();
            return;
        }
        const summary = readSummary(thread);
        if (!summary) {
            return;
        }
        rows.value = rows.value.map((row) =>
            row.linked && row.reference === id && row.container.type === "mail-message"
                ? { ...row, count: summary.count, draft: summary.drafts > 0 }
                : row
        );
    } catch {
        relistSoon();
    }
}

/**
 * Puts the list back where it was, once there is something to scroll.
 *
 * After the rows are in the DOM rather than on mount: a scroller with no content in it has no offset
 * to take, so setting it before the first paint sets it to zero.
 */
async function restoreScroll(): Promise<void> {
    const wanted = scrollTop.value;
    if (wanted <= 0) {
        return;
    }
    await nextTick();
    const viewport = listEl.value;
    if (!viewport) {
        return;
    }
    // The offset was taken on a list that had been paged further than one page, so the pages are
    // taken again until it can be reached — or until the folder runs out.
    for (let guard = 0; guard < 40; guard += 1) {
        if (!after || shown.value.length * rowHeight.value >= wanted + viewport.clientHeight) {
            break;
        }
        await loadMore();
        await nextTick();
    }
    viewport.scrollTop = wanted;
    scrollTop.value = viewport.scrollTop;
}

function onScroll(): void {
    const viewport = listEl.value;
    scrollTop.value = viewport?.scrollTop ?? 0;
    // The window follows the offset on its own ({@link drawn}); what scrolling has to decide is
    // whether there is another page to take.
    void fillViewport();
}

/**
 * The row {@link revealed} names: selected, unhidden and scrolled to.
 *
 * Selected even when it is not a row of this folder — the reader draws any container it is given, and
 * {@link follow} hoists a mail into the conversation holding it when there is one. Only the scrolling
 * needs a row, because only a row is a thing on screen to scroll to.
 */
/** The mail inside {@link revealed} that was asked for, when the asker knew — see {@link showRevealed}. */
let revealedMessage: string | undefined;

/**
 * Which reveal is the current one. **A newer one ends an older one**, quietly (2026-10-19): a reveal
 * that has not found its row keeps paging after the reader has shown the mail — the open it was
 * traced under already over — and one still going when the next notification was opened paged on
 * under *that* open's trace and ended it as "row not found". It also restarted nothing: the new
 * reveal's listing left the old one's pages coming back to nobody, so it counted forty pages it had
 * never read.
 */
let revealing = 0;

/** Until a page being taken has landed — or ten seconds, since a listing can end without saying so. */
function pageInFlight(): Promise<void> {
    if (!filling.value) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const done = (): void => {
            clearTimeout(timer);
            stop();
            resolve();
        };
        const timer = setTimeout(done, 10_000);
        const stop = watch(filling, (now) => {
            if (!now) {
                done();
            }
        });
    });
}

async function showRevealed(): Promise<void> {
    const id = revealed.value;
    if (!id) {
        return;
    }
    const turn = ++revealing;
    const superseded = (): boolean => turn !== revealing;
    revealed.value = undefined;
    selected.value = id;
    selectedRow.value = undefined;
    // A filter typed earlier can be hiding the very row that was asked for, and a list that answers
    // "no thread matches" to a mail somebody has just clicked on is the search saying it found
    // nothing where it has in fact found something. Clearing it lists the folder again, so this
    // waits for that listing rather than for a re-render.
    if (filter.value.trim()) {
        filter.value = "";
        await load();
        if (superseded()) {
            return;
        }
    }
    // A hit is as likely to be the oldest mail in the folder as the newest, and the folder is paged:
    // the row may be in a page nobody has asked for yet.
    // A conversation is listed by its mail (`FILED_VERSION`): the row for the very mail that was
    // asked for when this folder has one, and otherwise any row whose conversation it is — the newest
    // of them, which is the first one down.
    const message = revealedMessage;
    revealedMessage = undefined;
    const find = (): number => {
        const exact = message ? shown.value.findIndex((candidate) => candidate.container.id === message) : -1;
        return exact >= 0
            ? exact
            : shown.value.findIndex((candidate) => candidate.container.id === id || candidate.reference === id);
    };
    let at = find();
    traceOpen("mail: list searched", at >= 0 ? "found" : { missing: id, message, rows: shown.value.length });
    if (at < 0) {
        /**
         * **Listed again from the top before paging down**, because the row is most often *newer*
         * than the list, not older: a notification is about a mail that has just arrived, and a
         * folder already on screen has rows from before it — the change that would have redrawn it is
         * still on its way, or was missed while the phone slept. Paging only ever reads further
         * *down*, past the end of what is drawn, so it could not find that row at all: it read up
         * to forty pages of two hundred, one after the other, and then gave up (2026-10-13).
         */
        await load({ quiet: true });
        if (superseded()) {
            return;
        }
        at = find();
        traceOpen("mail: list read again", at >= 0 ? "found" : { missing: true, rows: shown.value.length });
    }
    let pages = 0;
    let stalled = false;
    for (let guard = 0; at < 0 && after && guard < 40; guard += 1) {
        // A page the window is already taking is the next page: waited for, not asked for twice.
        await pageInFlight();
        if (superseded()) {
            return;
        }
        at = find();
        if (at >= 0 || !after) {
            break;
        }
        const cursor = after;
        await loadMore();
        if (superseded()) {
            return;
        }
        if (after === cursor) {
            // Nothing was read: a page already in flight, a listing started underneath, a failure.
            // Counting it as a page searched is how forty pages went by in a quarter of a second.
            stalled = true;
            break;
        }
        pages += 1;
        at = find();
    }
    if (pages > 0 || stalled) {
        traceOpen("mail: paged down", { pages, rows: shown.value.length, ...(stalled && { stalled }) });
    }
    if (at < 0) {
        traceOpen("mail: row not found", { ended: !after }, "failed");
        return;
    }
    selectedSubject.value = shown.value[at]!.subject;
    selectedRow.value = shown.value[at]!.id;
    await nextTick();
    scrollToIndex(at);
    traceOpen("mail: row selected");
}

/**
 * A folder opened as a tab of its own, answering for what is found in it (ADR 0059).
 *
 * Registered only when this list **is** the container's view. Inside the account it shares that
 * view's context, and a second registrar on one context is two answers to the same question — so the
 * account's own navigator would be the one overwritten, and a hit under the account would be shown by
 * whichever folder happened to be on screen.
 */
async function revealHere(target: MailTarget): Promise<boolean> {
    if (target.folderId !== folderId.value) {
        // Another folder entirely: this view cannot show it, and the shell opens the mail in a tab.
        return false;
    }
    if (!target.rowId) {
        // The folder itself was the hit, and it is what this view already is.
        return true;
    }
    revealed.value = target.rowId;
    revealedMessage = target.messageId;
    if (!loading.value) {
        await showRevealed();
    }
    if (target.messageId && !showInThread(target.rowId, target.messageId)) {
        queueMessage(target.rowId, target.messageId);
    }
    return true;
}

/**
 * "Check now": the platform forwards it to this plugin's service, which reads the account (ADR 0010).
 *
 * The service is **already** checking every account on a timer of its own (`MAIL_POLL_MS`, a minute by
 * default), whether or not anybody has this folder open, and it will go on doing so with every browser
 * closed — that is what makes it a mirror rather than a client, and it is what a push notification
 * will hang off when there is one. So this button is not how mail arrives; it is how you stop waiting
 * up to a minute for it. Hence an icon rather than a call to action, and hence the "checked HH:MM"
 * beside it: the honest thing to show is when the mirror last ran, not an invitation to run it.
 */
async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: folderId.value, action: "refresh" });
        await load();
        checkedAt.value = Date.now();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

/**
 * Where a thread opens (§7.6: "clicking a thread splits the pane").
 *
 * The split is drawn **here**, inside the folder's own view, rather than by asking the shell for a
 * second pane. That is the difference between a plugin arranging its own surface — which this is, and
 * which it is entitled to do — and a plugin deciding where its successor goes in the shell's layout,
 * which is the thing the previous comment here refused to do and still refuses.
 *
 * **A pane too narrow for two columns reads in one** — the conversation over the list, the way a phone
 * does mail — rather than in a tab of its own. It used to open a tab, which on a phone-sized window
 * was a tab strip filling up with one mail each and no way back to the folder but to find its tab.
 * Now it stays here, and back — the reader's own arrow, `Alt+←` or the mouse's (`ui.backStep`) —
 * returns to the list where it was left: the list is only covered, not unmounted, so it keeps its scroll and its window of rows.
 * Widening the pane puts the two columns back with the same conversation open.
 *
 * The reader is mounted with `ui.embed`, so the thread is rendered by the platform in a shadow root of
 * its own: this list does not import `MailThread` for the reading pane, and would render a thread from
 * another plugin just as well if mail ever had one.
 */
/**
 * Lowered from 900, which asked for a maximised window before a folder would ever show its reading
 * pane. The floor is now what the two columns actually need — `MIN_LIST` plus `MIN_READER` — so every
 * pane that can hold both splits, and `listPx` can always honour the promise.
 */
const SPLIT_AT = 576;

const paneEl = ref<HTMLElement>();

/**
 * What actually scrolls, which is not the element this component writes.
 *
 * The list is a `ScrollArea` (CLAUDE.md §3) and reka puts the scrolling box one level in, so the
 * offset this view remembers and the width the separator drags are read from the viewport rather than
 * from the component's own root. A `computed` over the pane, because the viewport does not exist
 * until the component has mounted and is replaced if it ever remounts.
 */
const listEl = computed(
    () => paneEl.value?.querySelector<HTMLElement>(".mail-list > [data-slot=scroll-area-viewport]") ?? undefined
);
const paneWidth = ref(0);
/** The `<ul>` the rows are in, for measuring one of them. See {@link measureRow}. */
const rowsEl = ref<HTMLElement>();
const readerEl = ref<HTMLElement>();

const canSplit = computed(() => paneWidth.value >= SPLIT_AT);

/**
 * The width the list is actually drawn at. The remembered 384 (or whatever it was dragged to on a wide
 * monitor) would leave a 576px pane under 200px of reader, so the clamp that guards the drag guards
 * the render too — without forgetting the width, which comes back when the pane widens again.
 */
const listPx = computed(() => clampWidth(listWidth.value));
const reading = computed(() => selected.value);
/** One column: the conversation, when there is one, drawn over the list instead of beside it. */
const stacked = computed(() => !canSplit.value && reading.value !== undefined);
/** Two columns: the list at its own width, the conversation beside it. */
const besides = computed(() => canSplit.value && reading.value !== undefined);

/*
 * The conversation in the reader, told to the shell. It can see this tab — the account or the
 * folder — and not what is open inside it, so a notification about a mail being read here, marked
 * read-when-opened, stayed unread until the mail was opened in a tab of its own. The shell counts a
 * notification's container or its parent, so the thread covers every message in it.
 */
watch(reading, (id) => props.ctx.ui.showing?.(id ? [id] : []), { immediate: true });
onBeforeUnmount(() => props.ctx.ui.showing?.([]));

/**
 * Back, from a conversation read on its own, goes to the list. Offered for exactly as long as that is
 * what is on screen — closing the conversation, or widening the pane until the list is beside it,
 * takes the step back again.
 */
let withdrawBack: (() => void) | undefined;
watch(
    [stacked, folderTitle],
    ([one, title]) => {
        withdrawBack?.();
        withdrawBack = one ? props.ctx.ui.backStep?.(title || "the list", closeReader) : undefined;
    },
    { immediate: true }
);
onBeforeUnmount(() => withdrawBack?.());
/** The row being read, for the reader's header — which is the only caption that conversation gets. */
const readingRow = computed(
    () =>
        rows.value.find((row) => row.id === selectedRow.value) ??
        rows.value.find((row) => row.container.id === reading.value)
);
/** …falling back to what the row said when it was clicked, for a conversation that is not a row here. */
const readingSubject = computed(() => readingRow.value?.subject ?? selectedSubject.value);

/**
 * What is being read is not a row: read the row that holds it.
 *
 * A search hit lands on a *message*, and the row for it is the conversation one level up — so the
 * reading pane's selection is hoisted rather than left pointing at something the list cannot mark.
 * Here rather than by opening a tab: a split pane *is* where the reader is, and sending them
 * somewhere else is the shell answering a question nobody asked.
 *
 * Only into a row of *this* folder: a message that has moved somewhere else entirely is a message this
 * pane has no claim on, and the reader closes itself the ordinary way.
 */
async function follow(): Promise<void> {
    const id = selected.value;
    if (!id || rows.value.some((row) => row.container.id === id || row.reference === id)) {
        return;
    }
    try {
        const container = await props.ctx.containers.get(id);
        if (container.parentId && rows.value.some((row) => row.container.id === container.parentId)) {
            selected.value = container.parentId;
            selectedRow.value = undefined;
            return;
        }
        /**
         * What was being read has been deleted under the reader — a conversation trashed from the
         * tree, a draft thrown away. Any row of this folder for the same conversation is the honest
         * place to land, found by `threadKey`, which is what a thread is keyed by and what every mail
         * in it also carries; nothing matching closes the reader, which is the truth.
         */
        if (container.deletedAt) {
            const key = text(container, "threadKey");
            const row = key
                ? rows.value.find((candidate) => text(candidate.container, "threadKey") === key)
                : undefined;
            selected.value = row?.container.id;
            selectedRow.value = row?.id;
        }
    } catch {
        /**
         * Gone, or no longer readable — and the shell answers a deleted container this way rather than
         * with `deletedAt`, so a draft thrown away lands here. Nothing settles it later: the reader
         * went on embedding the draft and said it was not shared with you. No row, nothing to read, so
         * nothing selected. Unless a click moved the selection while this was asking.
         */
        if (selected.value === id) {
            closeReader();
        }
    }
}

/**
 * What a row opens: the conversation, which is what {@link Row.reference} already names.
 *
 * For a row this folder holds, that is the row. For a **link** — the reply filed into its
 * conversation — it is the conversation, because a mail you sent read on its own is half of an
 * exchange with no sign of the other half, and the conversation is the thing that answers "what was
 * this about". The mirror writes it on the link, so this costs no request: a `Sent` folder of fifty
 * rows would otherwise be fifty conversations nobody has asked about yet.
 */
function openThread(row: Row): void {
    selected.value = row.reference;
    selectedRow.value = row.id;
    // What the reader's header says. A conversation opened from a link is not a row of this folder, so
    // the header has nothing of its own to read — and an empty strip above a mail is worse than the
    // subject that was on the row you clicked.
    selectedSubject.value = row.subject;
    // A row is one mail, and the conversation opens **at** it: the mail you sent, in the exchange
    // that has since gone on past it — and only it, not the reply that came after it as well. Told
    // directly when that conversation is already drawn, left for it to pick up as it mounts otherwise.
    if (row.container.type === "mail-message" && row.reference !== row.container.id) {
        if (!showInThread(row.reference, row.container.id, { only: true })) {
            queueMessage(row.reference, row.container.id, { only: true });
        }
    }
}

function closeReader(): void {
    selected.value = undefined;
    selectedRow.value = undefined;
    selectedSubject.value = "";
}

/**
 * Whether a row is the one being read.
 *
 * The **row** that was clicked, when there is one: several rows can open the same conversation — the
 * three mails you sent in it are three rows of `Sent` — and marking all of them says nothing about
 * which one you are looking at. Otherwise, whatever row holds what the reader is showing, which is
 * how a search hit or a conversation opened from elsewhere is marked.
 */
function isReading(row: Row): boolean {
    const clicked = selectedRow.value;
    if (clicked && rows.value.some((candidate) => candidate.id === clicked)) {
        return row.id === clicked;
    }
    return row.container.id === reading.value;
}

/**
 * The row a right-click landed on, for the one menu the list has.
 *
 * One `ContextMenu` around the list rather than one per row — a folder draws hundreds — with the row
 * found from the element that was clicked. A right-click between rows is `preventDefault`ed, which is
 * what reka's trigger checks before opening, so it opens nothing rather than an empty menu.
 */
const menuRow = shallowRef<Row>();
const canEdit = computed(() => props.ctx.permission.value !== "view");

function pickMenuRow(event: MouseEvent): void {
    // The listener is inside this plugin's shadow root, so the target is the element itself.
    const id = (event.target as Element | null)?.closest?.("[data-row]")?.getAttribute("data-row");
    menuRow.value = id ? rows.value.find((row) => row.id === id) : undefined;
    if (!menuRow.value) {
        event.preventDefault();
    }
}

/** A conversation or a mail — what `read`, `trash`, `junk` and `notJunk` accept. A draft is neither. */
function isMail(row: Row): boolean {
    return row.container.type === "mail-thread" || row.container.type === "mail-message";
}

/**
 * "Mark as read" from the menu: the same `read` opening the mail sends (`lib/read.ts`), but awaited
 * and reported, because here somebody asked for it. The bold row goes out with the change that
 * follows.
 */
function markRowRead(row: Row): Promise<void> {
    return fromMenu(props.ctx, "Marking as read", () =>
        props.ctx.rpc({ containerId: row.container.id, action: "read" })
    );
}

function moveRow(row: Row, action: "trash" | "junk" | "notJunk"): Promise<void> {
    return fromMenu(props.ctx, moveLabel(action, folderRole.value), () =>
        moveMail(props.ctx, row.container.id, action, folderRole.value)
    );
}

/** An unsent mail thrown away. The service takes it out of the server's drafts mailbox too. */
async function discardDraft(row: Row): Promise<void> {
    const sure = await props.ctx.ui.confirm("Discard this draft?", {
        description: "The unsent mail is deleted, here and in the mailbox's drafts.",
        confirmLabel: "Discard"
    });
    if (sure) {
        await fromMenu(props.ctx, "Discarding the draft", () => props.ctx.containers.remove(row.container.id));
    }
}

/** Out to a tab, from the reader's own header: the one control that escalates a glance to a place. */
function openInTab(): void {
    if (selected.value) {
        props.ctx.ui.open(selected.value, { exact: true, permanent: true });
    }
}

/**
 * Mounting and unmounting the embedded thread.
 *
 * Guarded by a generation counter because `ui.embed` is async and a person clicking down a list is
 * faster than it resolves: without this, two clicks in quick succession can settle in the order they
 * finished rather than the order they were made, leaving the second-to-last thread on screen.
 */
let disposeReader: (() => void) | undefined;
let readerGeneration = 0;

async function mountReader(containerId: string | undefined): Promise<void> {
    const mine = ++readerGeneration;
    disposeReader?.();
    disposeReader = undefined;
    if (!containerId) {
        return;
    }
    await nextTick();
    const element = readerEl.value;
    if (!element || mine !== readerGeneration) {
        return;
    }
    // `embed`, and without the shell's caption: this reader draws one header of its own, with the
    // subject in the same strip as the close and open-in-a-tab controls. Two strips — ours with the
    // buttons, the shell's with the subject directly under it — was two bars of chrome above every
    // mail, saying between them what one line says.
    const dispose = await props.ctx.ui.embed(containerId, element, { mode: "embed", chrome: "none" });
    if (mine === readerGeneration) {
        disposeReader = dispose;
    } else {
        // Superseded while mounting: this one never becomes visible, so it is disposed here rather
        // than left to leak a mounted Vue app behind the reader that did win.
        dispose();
    }
}

watch(reading, (containerId) => void mountReader(containerId));
// And whatever was selected before this list existed: a new mail written from another folder switches
// to Drafts with the draft already chosen (`MailAccount.compose`), and a watcher never hears a value
// that was there from the start — the reader opened with its header and nothing under it.
// Reads an earlier window made offline and closed before the network came back (`lib/read.ts`).
onMounted(() => settleOwed(props.ctx));

onMounted(() => {
    if (reading.value) {
        void mountReader(reading.value);
    }
});

/**
 * A reveal written while this list is already up — the account showing a hit in the folder on screen,
 * rather than switching to another one. The freshly-mounted case is handled by {@link load}, which is
 * the only place that knows when the rows have arrived.
 */
watch(revealed, (id) => {
    if (id && !loading.value) {
        void showRevealed();
    }
});

onBeforeUnmount(() => {
    readerGeneration += 1;
    disposeReader?.();
    disposeReader = undefined;
});

/**
 * The separator between the list and what is being read, as a handle.
 *
 * A fixed 24rem was a guess about a pane whose width this component cannot know: a mail column that is
 * right on a laptop is a third of a wide monitor. Dragging it is the ordinary way to say so, and where
 * it is left is view state (`ctx.view`) like everything else here, so it survives the pane being split
 * and the tab being carried elsewhere.
 *
 * Pointer events with capture rather than mouse events: capture is what keeps the drag alive when the
 * pointer leaves the 5px strip it started on, which at any real speed is immediately, and it is the
 * one mechanism that works for a touch drag as well.
 */
const MIN_LIST = 256;
const MIN_READER = 320;
const STEP = 24;

function clampWidth(px: number): number {
    const room = paneWidth.value || px + MIN_READER;
    return Math.max(MIN_LIST, Math.min(px, room - MIN_READER));
}

const dragging = ref(false);

function startResize(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = listEl.value?.getBoundingClientRect().width ?? listWidth.value;
    handle.setPointerCapture(event.pointerId);
    dragging.value = true;

    const move = (moved: PointerEvent): void => {
        listWidth.value = clampWidth(startWidth + (moved.clientX - startX));
    };
    const stop = (): void => {
        dragging.value = false;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    event.preventDefault();
}

/** The keyboard half of the same control: a separator nobody can reach with a key is not a control. */
function nudge(by: number): void {
    listWidth.value = clampWidth(listPx.value + by);
}

const checkedLabel = computed(() =>
    checkedAt.value
        ? new Date(checkedAt.value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
        : ""
);

/** Registers this list as the folder's navigator — only when it *is* the folder's view. */
function registerFolderNavigator(): void {
    // Only when this list *is* the folder's view, and torn down with the component for the same
    // reason everything else here is: see `revealHere`, and the note on `stop` below.
    if (!props.folderId) {
        onBeforeUnmount(
            registerNavigator(props.ctx, {
                reveal: revealHere,
                /**
                 * The mail on screen, then this folder (ADR 0059).
                 *
                 * The same two questions the account view asks, one level in and with no account above
                 * them: a folder opened from the tree is a pane whose subject *is* the mailbox.
                 */
                scopes(): SearchScope[] {
                    const folder: SearchScope = {
                        containerId: props.ctx.containerId,
                        label: props.ctx.container.value.title,
                        upstream: true
                    };
                    return selected.value
                        ? [
                              {
                                  containerId: selected.value,
                                  label: selectedSubject.value || "This conversation",
                                  answeredHere: true
                              },
                              folder
                          ]
                        : [folder];
                }
            })
        );
    }
}

/**
 * Following the tree, in the smallest redraw each change actually needs.
 *
 * Three kinds arrive here, and only the last of them can change which rows exist:
 *
 * 1. **inside a conversation on screen** — a mail marked read, a reply mirrored into a thread.
 *    A thread's messages are children of the *thread*, so this folder used to hear nothing at all
 *    about them and drew a row that stayed bold after it had been read.
 * 2. **a row's own container**, renamed or re-summarised: which since ADR 0027 is how most of
 *    the first kind arrives as well, because the row a conversation draws is written on it.
 * 3. **anything else in the folder** — a mail arriving, a conversation deleted. Only then is the
 *    folder listed again.
 *
 * Both of the first two redraw one row (see {@link refreshRow}) and neither touches the scroll.
 * Coalesced, because they arrive in bursts: reading a conversation of fifteen writes fifteen
 * revisions, and the list wants to be redrawn once when they have all landed.
 */
function followTree(): void {
    const dirty = new Set<string>();
    /** Conversations in the folder that changed without being rows of it — see {@link conversationChanged}. */
    const conversations = new Set<string>();
    let pending: ReturnType<typeof setTimeout> | undefined;
    let reloading = false;

    function later(): void {
        clearTimeout(pending);
        pending = setTimeout(() => {
            const ids = [...dirty];
            dirty.clear();
            const touched = [...conversations];
            conversations.clear();
            if (reloading) {
                reloading = false;
                void load({ quiet: true });
                return;
            }
            for (const id of touched) {
                void conversationChanged(id);
            }
            for (const id of ids) {
                void refreshRow(id);
            }
        }, 200);
    }

    const stop = props.ctx.containers.onChanged((event) => {
        // A row is drawn from containers, never from a mail's text, so a body arriving changes nothing
        // here — and a sync filing three hundred of them must not relist the folder for each (ADR 0135).
        if (event.change === "content") {
            return;
        }
        /**
         * What a row is about has gone — a draft sent or thrown away, a mail deleted from the tree.
         * Taken off the list, and out of the reader, **now**: the relist below is 200 ms and a
         * listing away, and until it lands the reader embeds a container the shell has already
         * dropped, which it draws as "not shared with you". A draft in a conversation is a row of
         * the Drafts folder through a link, so its deletion is not an event about this folder at all.
         */
        if (event.change === "deleted" && rows.value.some((row) => row.container.id === event.containerId)) {
            rows.value = rows.value.filter((row) => row.container.id !== event.containerId);
            if (selected.value === event.containerId) {
                closeReader();
            }
            reloading = true;
            later();
            return;
        }
        const inside = rows.value.find((row) => row.container.id === event.parentId);
        const itself =
            event.change === "updated" ? rows.value.find((row) => row.container.id === event.containerId) : undefined;
        const row = inside ?? itself;
        if (row) {
            dirty.add(row.container.id);
            later();
            return;
        }
        if (event.parentId === folderId.value) {
            if (event.change === "updated") {
                conversations.add(event.containerId);
            } else {
                reloading = true;
            }
            later();
        }
    });

    /**
     * Torn down on *unmount*, not on the view's disposal.
     *
     * Inside the account view this component is rebuilt every time the rail moves — `ctx.onDispose`
     * fires when the whole view closes, so hooking it here would leave a subscription and a resize
     * observer behind for every folder anybody visited, all of them still redrawing a list that is no
     * longer on screen.
     */
    onBeforeUnmount(() => {
        clearTimeout(pending);
        stop();
    });
}

/** Watches the pane's width and the scroller's height, which the split and the row window are built from. */
function watchPaneSizes(): void {
    // The pane's own width, not the window's: this view is as often half a screen as all of it, and
    // the split has to close when the pane it lives in is narrowed rather than when the browser is.
    const observer = new ResizeObserver((entries) => {
        paneWidth.value = entries[0]?.contentRect.width ?? 0;
    });
    if (paneEl.value) {
        paneWidth.value = paneEl.value.getBoundingClientRect().width;
        observer.observe(paneEl.value);
    }

    /**
     * How tall the scroller is, and how tall a row is in it — both watched rather than read once.
     *
     * The window is built out of these two numbers ({@link drawn}), and both change without the list
     * reloading: a pane is dragged wider, the reader beside it opens, and the rows themselves become
     * two lines at narrow widths because `.mail-rows` is a container query.
     */
    const sizes = new ResizeObserver(() => {
        viewportHeight.value = listEl.value?.clientHeight ?? 0;
        measureRow();
        void fillViewport();
    });
    const watchViewport = watch(
        listEl,
        (viewport, was) => {
            if (was) {
                sizes.unobserve(was);
            }
            if (viewport) {
                viewportHeight.value = viewport.clientHeight;
                sizes.observe(viewport);
            }
        },
        { immediate: true }
    );
    onBeforeUnmount(() => {
        observer.disconnect();
        sizes.disconnect();
        watchViewport();
    });
}

onMounted(() => {
    void load();
    registerFolderNavigator();
    followTree();
    watchPaneSizes();
});
/**
 * The "checking now" spin, which is three utilities where it used to be a rule and a `@keyframes`.
 *
 * Tailwind ships `animate-spin`, and `motion-reduce` is the same media query the stylesheet spelled
 * out by hand — so ``.mail-icon-button`[data-busy] svg`, `@keyframes mail-spin` and the reduced-motion block
 * that went with them are gone. They were also written twice: mail and mediawiki had the same six
 * lines under different names, which is what a rule copied between plugins does.
 */
const BUSY = "data-[busy]:[&_svg]:animate-spin motion-reduce:[&_svg]:animate-none";
</script>

<template>
    <div
        ref="paneEl"
        class="mail-pane relative flex h-full min-h-0"
        :data-split="besides ? '' : undefined"
        :data-stacked="stacked ? '' : undefined"
        data-slot="mail-list"
    >
        <!--
            A column: the filter bar above, and the scroller under it. The bar used to be `sticky` inside
            the scroller, which kept it in place but put the scrollbar beside it too — the bar ran from
            the top of the pane, through the header, rather than along the rows it scrolls.

            `--note-head` is the height every top bar in the product is (the shell's `index.css` says
            why), which is what makes this the *same* bar as the reader's beside it and the chat rail's
            in the next pane; the border is the line those two already draw.

            The padding is the rows', not the scroller's: the bar is positioned against the
            `ScrollArea`'s root, so an inset on it would leave the bar hanging in the gutter.
        -->
        <div
            class="mail-list-column flex min-h-0 min-w-0 flex-1 flex-col"
            :style="besides ? { flex: `0 0 ${listPx}px` } : undefined"
            :inert="stacked || undefined"
        >
            <header
                class="flex flex-none items-center gap-2 border-b border-border bg-background px-5 [block-size:var(--note-head,3.25rem)]"
                :class="[besides && 'pr-3', $slots.lead && 'pl-2']"
            >
                <!-- What the account puts at the head of the list when it has no room for its rail. -->
                <slot name="lead" />
                <Input
                    v-model="filter"
                    class="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-[0.6rem] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                    type="search"
                    placeholder="Search this folder"
                    aria-label="Search this folder"
                />
                <span v-if="checkedLabel" class="text-[0.75rem] whitespace-nowrap text-muted-foreground"
                    >checked {{ checkedLabel }}</span
                >
                <Button
                    v-if="(folderRole === 'trash' || folderRole === 'junk') && ctx.permission.value !== 'view'"
                    class="flex-none"
                    variant="outline"
                    size="sm"
                    type="button"
                    :disabled="emptying"
                    @click="emptyThisFolder"
                    >Empty</Button
                >
                <Button
                    :class="[BUSY, 'size-8 flex-none text-muted-foreground']"
                    variant="ghost"
                    size="icon"
                    type="button"
                    :disabled="refreshing"
                    :data-busy="refreshing || undefined"
                    aria-label="Check for new mail now"
                    data-tip="Check for new mail now — the server checks on its own every minute"
                    @click="refresh"
                >
                    <!-- Inline rather than an icon font: a plugin's asset budget is its own bundle. -->
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>
            </header>

            <ScrollArea class="mail-list min-h-0 flex-1" @scroll.capture="onScroll">
                <div
                    class="flex flex-col gap-3 px-5 pt-3 pb-8 text-[0.875rem] text-foreground"
                    :class="besides && 'pr-3'"
                >
                    <p v-if="failure" class="px-[0.1rem] py-2 text-destructive">{{ failure }}</p>
                    <p v-else-if="loading" class="px-[0.1rem] py-2 text-muted-foreground select-none">Loading…</p>
                    <p
                        v-else-if="rows.length === 0 && filter.trim()"
                        class="px-[0.1rem] py-2 text-muted-foreground select-none"
                    >
                        No subject, sender or recipient in this folder matches “{{ filter }}”. Search (Ctrl+K) reads the
                        mail itself, and asks the mail server too.
                    </p>
                    <p v-else-if="rows.length === 0" class="px-[0.1rem] py-2 text-muted-foreground select-none">
                        Nothing mirrored here yet. The server checks every minute; the button checks now.
                    </p>

                    <ContextMenu v-else>
                        <ContextMenuTrigger as-child>
                            <ul ref="rowsEl" class="mail-rows" @contextmenu="pickMenuRow">
                                <!--
                                    The rows above and below the window, as height and nothing else. This is
                                    what makes the scrollbar the folder's rather than the window's: the
                                    scroller is as tall as every row loaded, while a screenful of them is in
                                    the DOM.
                                -->
                                <li
                                    v-if="padTop > 0"
                                    class="mail-pad"
                                    :style="{ height: `${padTop}px` }"
                                    aria-hidden="true"
                                ></li>
                                <li v-for="row in drawn" :key="row.id" data-row-item>
                                    <button
                                        class="mail-row"
                                        type="button"
                                        draggable="true"
                                        :data-row="row.id"
                                        :data-unread="row.unread || undefined"
                                        :data-selected="isReading(row) || undefined"
                                        :aria-current="isReading(row) ? 'true' : undefined"
                                        @click="openThread(row)"
                                        @dragstart="startMailDrag($event, row.reference, row.subject)"
                                    >
                                        <MailAvatar :info="avatarFor(row)" />

                                        <span class="mail-row-from">
                                            <!-- Said on the row, because a folder is where you go looking for the
                                     reply you never finished. -->
                                            <span
                                                v-if="row.pending === 'failed'"
                                                class="mr-[0.35rem] rounded-full bg-[color-mix(in_oklch,var(--destructive)_18%,transparent)] px-[0.4rem] py-[0.05rem] text-[0.6875rem] font-semibold tracking-[0.02em] text-foreground uppercase"
                                                data-testid="mail-row-not-sent"
                                                >Not sent</span
                                            >
                                            <span
                                                v-else-if="row.pending === 'sending'"
                                                class="mr-[0.35rem] rounded-full bg-muted px-[0.4rem] py-[0.05rem] text-[0.6875rem] font-semibold tracking-[0.02em] text-muted-foreground uppercase"
                                                >Sending</span
                                            >
                                            <span
                                                v-else-if="row.draft"
                                                class="mr-[0.35rem] rounded-full bg-[color-mix(in_oklch,var(--primary)_18%,transparent)] px-[0.4rem] py-[0.05rem] text-[0.6875rem] font-semibold tracking-[0.02em] text-foreground uppercase"
                                                >Draft</span
                                            >
                                            {{ labelFor(row) }}
                                        </span>
                                        <span class="mail-row-subject">{{ row.subject }}</span>
                                        <span class="mail-row-preview">{{ row.preview }}</span>

                                        <!-- Always rendered, empty or not: a badge that appears only sometimes is a badge
                             that shoves the time sideways from row to row. -->
                                        <span class="mail-row-count">{{ row.count > 1 ? row.count : "" }}</span>
                                        <span class="mail-row-when" :data-tip="row.fullWhen">{{ row.when }}</span>
                                    </button>
                                </li>
                                <li
                                    v-if="padBottom > 0"
                                    class="mail-pad"
                                    :style="{ height: `${padBottom}px` }"
                                    aria-hidden="true"
                                ></li>
                            </ul>
                        </ContextMenuTrigger>
                        <!-- The row's menu (see `menuRow`): what the buttons under an open mail do, for a
                             mail that is not open. -->
                        <!-- A panel at the bottom edge on a phone, for the reason the tree's row menu is one: it is
                             held open on a row in a list, so the place it would open is covered. -->
                        <ContextMenuContent
                            v-if="menuRow"
                            class="note-phone-sheet w-56"
                            data-testid="mail-row-menu"
                            @pointer-down-outside="noClickThrough"
                        >
                            <ScrollArea
                                class="scroll-area-bounded"
                                style="--scroll-area-bound: var(--note-sheet-body, calc(70vh - 3rem))"
                            >
                                <ContextMenuItem @select="openThread(menuRow)">
                                    <component :is="ctx.ui.icon('mail-open')" class="size-4 text-muted-foreground" />
                                    Open
                                </ContextMenuItem>
                                <ContextMenuItem
                                    @select="ctx.ui.open(menuRow.reference, { exact: true, permanent: true })"
                                >
                                    <component
                                        :is="ctx.ui.icon('external-link')"
                                        class="size-4 text-muted-foreground"
                                    />
                                    Open in a tab
                                </ContextMenuItem>
                                <template v-if="isMail(menuRow)">
                                    <ContextMenuSeparator />
                                    <ContextMenuItem
                                        :disabled="!canEdit || !menuRow.unread"
                                        @select="markRowRead(menuRow)"
                                    >
                                        <component
                                            :is="ctx.ui.icon('check-check')"
                                            class="size-4 text-muted-foreground"
                                        />
                                        Mark as read
                                    </ContextMenuItem>
                                    <ContextMenuItem
                                        v-for="action in movesFor(folderRole)"
                                        :key="action"
                                        :disabled="!canEdit"
                                        :variant="action === 'trash' ? 'destructive' : 'default'"
                                        @select="moveRow(menuRow, action)"
                                    >
                                        <component
                                            :is="
                                                ctx.ui.icon(
                                                    action === 'trash'
                                                        ? 'trash-2'
                                                        : action === 'junk'
                                                          ? 'shield-alert'
                                                          : 'inbox'
                                                )
                                            "
                                            class="size-4"
                                            :class="action !== 'trash' && 'text-muted-foreground'"
                                        />
                                        {{ moveLabel(action, folderRole) }}
                                    </ContextMenuItem>
                                </template>
                                <template v-else-if="menuRow.container.type === 'mail-draft'">
                                    <ContextMenuSeparator />
                                    <ContextMenuItem
                                        :disabled="!canEdit"
                                        variant="destructive"
                                        @select="discardDraft(menuRow)"
                                    >
                                        <component :is="ctx.ui.icon('trash-2')" class="size-4" />
                                        Discard draft
                                    </ContextMenuItem>
                                </template>
                            </ScrollArea>
                        </ContextMenuContent>
                    </ContextMenu>

                    <!--
                        The next page, on its way, said at the end where somebody who has scrolled to the
                        bottom is looking. Without it a list still taking a page and a list that has reached
                        the end of the folder are the same picture — which is exactly how two hundred
                        conversations once passed for a whole mailbox.
                    -->
                    <p
                        v-if="filling"
                        class="px-[0.1rem] py-2 text-muted-foreground select-none"
                        data-testid="mail-list-filling"
                    >
                        Loading more of this folder…
                    </p>
                </div>
            </ScrollArea>
        </div>

        <!-- The border between the two columns, and the handle that moves it. -->
        <div
            v-if="besides"
            class="note-resizer"
            :data-dragging="dragging || undefined"
            role="separator"
            aria-orientation="vertical"
            :aria-valuenow="Math.round(listPx)"
            aria-label="Resize the message list"
            tabindex="0"
            @pointerdown="startResize"
            @keydown.left.prevent="nudge(-STEP)"
            @keydown.right.prevent="nudge(STEP)"
        ></div>

        <!--
            The reader. Present only when a thread is selected *and* the pane has room, so narrowing
            the pane with one open puts it back in a tab's worth of space rather than squeezing two
            columns into one.
        -->
        <!-- In one column it covers the list rather than replacing it, so the list underneath keeps its
             scroll offset and its rows for when back uncovers it. -->
        <section
            v-if="reading"
            class="flex min-h-0 min-w-0 flex-1 flex-col"
            :class="stacked && 'absolute inset-0 z-10 bg-background'"
            aria-label="Selected conversation"
        >
            <!--
                One strip: what is being read, and the two things you can do to it. The embed below is
                mounted with `chrome: "none"` precisely so that this is the only caption on screen.
            -->
            <header
                class="flex items-center gap-2 border-b border-border pr-2 [block-size:var(--note-head,3.25rem)]"
                :class="stacked ? 'pl-1' : 'pl-3'"
            >
                <!-- In one column the way out is back to the list, and it sits where back always does. -->
                <Button
                    v-if="stacked"
                    :class="[BUSY, 'size-8 flex-none text-muted-foreground']"
                    variant="ghost"
                    size="icon"
                    type="button"
                    :aria-label="`Back to ${folderTitle || 'the list'}`"
                    :data-tip="`Back to ${folderTitle || 'the list'}`"
                    data-testid="mail-reader-back"
                    @click="closeReader"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="m12 19-7-7 7-7M19 12H5"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>
                <span class="min-w-0 flex-1 truncate font-semibold" :data-tip="readingSubject">{{
                    readingSubject
                }}</span>
                <Button
                    :class="[BUSY, 'size-8 flex-none text-muted-foreground']"
                    variant="ghost"
                    size="icon"
                    type="button"
                    aria-label="Open this conversation in a tab"
                    data-tip="Open in a tab"
                    @click="openInTab"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>
                <Button
                    v-if="!stacked"
                    :class="[BUSY, 'size-8 flex-none text-muted-foreground']"
                    variant="ghost"
                    size="icon"
                    type="button"
                    aria-label="Close this conversation"
                    data-tip="Close"
                    @click="closeReader"
                >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                        <path
                            d="M18 6 6 18M6 6l12 12"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                        />
                    </svg>
                </Button>
            </header>
            <!-- The shell mounts the thread in here, in a shadow root of its own. -->
            <div ref="readerEl" class="mail-reader-body min-h-0 flex-1 overflow-hidden"></div>
        </section>
    </div>
</template>

<style scoped>
/*
 * The message list's rows: one grid, restated at a narrow width, and the states a row can be in.
 *
 * **Here rather than in `style.css` because this is the only template that has a `.mail-row`.** The
 * rules are relationships between the parts of one row — which cell each part sits in, what the row's
 * unread and selected states do to the text inside it — and a scoped block is the closest a stylesheet
 * gets to living next to the markup it describes. What could not come along is the reach into
 * CodeMirror and the `[data-mode]` contract, which are about other components; those stay.
 *
 * **The grid is still CSS, and ADR 0004 is why.** Rewriting a named-area grid and its container query
 * as utilities makes it worse, not better: `grid-template-areas` has no utility, and the states are
 * descendant rules whose Tailwind form would be four `group-data-*` variants competing for one
 * property — resolved by Tailwind's emission order, which is the trap `chip.ts` records.
 */
.mail-rows {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    list-style: none;
    margin: 0;
    padding: 0;
    /*
     * **Scroll anchoring off, or the window walks.**
     *
     * The rows above the viewport are a spacer whose height changes every time the window moves, and
     * Chrome reads that as the page shifting under the reader: it compensates by moving the offset,
     * which moves the window, which resizes the spacer. Revealing a mail sixteen hundred rows down
     * landed ninety rows past it, in steps, as the two argued. A list that is drawing a slice of
     * itself is doing its own anchoring by definition (`scrollToIndex`, `measureRow`).
     */
    overflow-anchor: none;
}

/*
 * A separator *between* rows — `li + li`, so there is no line above the first or below the last. A
 * list fenced top and bottom reads as a box that ended; these are only there to keep two rows apart.
 *
 * Drawn on the list item rather than the button so it spans the full width including the avatar
 * gutter, and does not move when a row is hovered.
 */

.mail-rows > li + li {
    border-top: 1px solid var(--border);
}
/* The window's spacers are not rows: no line above them, and nothing in them to draw. */
.mail-rows > li.mail-pad {
    border-top: 0;
}

.mail-row {
    display: grid;
    /*
     * Avatar, sender, subject, preview, count, time.
     *
     * The last two columns are **fixed**, which is the point: the time sat immediately after a badge
     * that is only there when a thread has more than one message, so it landed in a different place on
     * every row. A column that is always the same width — with an empty cell in it when there is
     * nothing to say — is what makes a column of times read as a column.
     */
    grid-template-columns: auto minmax(7rem, 11rem) minmax(5rem, 1fr) minmax(0, 1.4fr) 1.75rem 4.5rem;
    grid-template-areas: "avatar from subject preview count when";
    gap: 0.15rem 0.75rem;
    align-items: center;
    width: 100%;
    padding: 0.5rem 0.6rem;
    border: 0;
    border-radius: calc(var(--radius) - 2px);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
}

/*
 * Read and unread, which is the one distinction a folder listing exists to make.
 *
 * **Neither state is filled.** A read row used to be a faint band, and in a folder where most mail has
 * been read that is a wall of grey with a few holes punched in it: the state that matters was drawn as
 * the *absence* of a colour rather than the presence of one. The band also had to be mixed down to a
 * third strength, because it came from `--muted`, which is the same token as `--accent` — at full
 * strength every read row looked permanently hovered, and hovering one said nothing.
 *
 * So the paper is the same under every row, and **unread** is what gets drawn: a dot in the leading
 * gutter in `--primary`, sender and subject at full strength, the line at 600. Three signals on the
 * few rows asking for attention instead of one smeared across the many that are not — and `--accent`
 * is left to mean only "under the pointer" or "open beside the list".
 */

.mail-row {
    background: transparent;
}

/*
 * The dot rides the avatar, rather than sitting in a gutter of its own.
 *
 * It had a `mark` column first, and in the wide layout that was fine. Stacked it was not: the row is
 * three lines tall there, so a 7px dot sat alone in the top-left corner of a 100px-tall column that
 * stayed empty all the way down, six pixels above the centre of the circle beside it — two circles of
 * different sizes, nearly but not quite aligned, marking a row neither of them touched.
 *
 * On the avatar it is attached to something, in both layouts, with no column to align down and no
 * width taken from the columns that have text in them. The ring is what keeps it legible against the
 * sender's colour, and it is the row's own paper: `--mail-row-paper` follows the row's background, or
 * a badge on a hovered row is drawn with a two-pixel halo of the wrong colour around it.
 */

.mail-row {
    --mail-row-paper: var(--background);
}

.mail-avatar {
    position: relative;
}

.mail-row[data-unread] .mail-avatar::after {
    content: "";
    position: absolute;
    top: -2px;
    right: -2px;
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 999px;
    background: var(--primary);
    box-shadow: 0 0 0 2px var(--mail-row-paper);
}

.mail-row .mail-row-from,
.mail-row .mail-row-subject {
    color: var(--muted-foreground);
}

.mail-row[data-unread] .mail-row-from,
.mail-row[data-unread] .mail-row-subject,
.mail-row[data-unread] .mail-row-when {
    color: var(--foreground);
    font-weight: 600;
}

.mail-row:hover,
.mail-row[data-selected] {
    background: var(--accent);
    color: var(--accent-foreground);
    --mail-row-paper: var(--accent);
}

/*
 * Under the pointer, or open beside the list, the row is one colour again — the read/unread greys
 * would otherwise fight the accent background they are sitting on. The weight stays, so an unread row
 * is still an unread row while it is being hovered.
 */

.mail-row:hover .mail-row-from,
.mail-row:hover .mail-row-subject,
.mail-row[data-selected] .mail-row-from,
.mail-row[data-selected] .mail-row-subject {
    color: inherit;
}

/* The avatar is `MailAvatar.vue`; the grid only says where it goes. A scoped selector reaches a
   child component's root element, which is what makes that split possible. */
.mail-avatar {
    grid-area: avatar;
}

.mail-row-from {
    grid-area: from;
}

.mail-row-subject {
    grid-area: subject;
}

.mail-row-preview {
    grid-area: preview;
    color: var(--muted-foreground);
    font-size: 0.8125rem;
}

.mail-row-from,
.mail-row-subject,
.mail-row-preview {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.mail-row-count {
    grid-area: count;
    justify-self: end;
    min-width: 1.25rem;
    padding: 0 0.35rem;
    border-radius: 999px;
    text-align: center;
    font-size: 0.75rem;
    line-height: 1.25rem;
}

/* Only a badge when there is a number in it: an empty pill is a smudge. */

.mail-row-count:not(:empty) {
    background: var(--muted);
    color: var(--muted-foreground);
}

.mail-row-when {
    grid-area: when;
    justify-self: end;
    color: var(--muted-foreground);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/*
 * Narrow: three rows instead of six columns.
 *
 * Sender and time on the first, subject and count on the second, the preview across the third — the
 * shape every mail client on a phone converges on, and the shape this list needs the moment a thread
 * is open beside it. The avatar spans all three.
 */

@container (max-width: 44rem) {
    .mail-row {
        grid-template-columns: auto minmax(0, 1fr) auto;
        grid-template-areas:
            "avatar from    when"
            "avatar subject count"
            "avatar preview preview";
        align-items: start;
        padding: 0.55rem 0.6rem;
    }

    .mail-avatar {
        align-self: start;
        margin-top: 0.1rem;
    }

    .mail-row-preview {
        /* Two lines of content on the third row: the extra one is free here and is what makes the
           stacked layout worth having over the single line it replaces. */
        white-space: normal;
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        /*
         * **Always two lines tall, even with one line to say.** The list is a window over rows of one
         * height (`measureRow`), and a clamp alone made a short preview's row 85 px against a long
         * one's 104. On a phone — where this layout is the only one — the window measured whichever
         * two rows it happened to draw, flipped between the heights as it moved, and re-scaled the
         * offset each time: the list jumped thousands of pixels back and then looped between two
         * places under a finger that was only scrolling down.
         */
        line-height: 1.25rem;
        height: 2.5rem;
    }
}
</style>
