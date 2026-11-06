import MailAccount from "./views/MailAccount.vue";
import MailHitRow from "./components/MailHitRow.vue";
import MailBodyOnly from "./views/MailMessage.vue";
import MailDraftView from "./views/MailDraftView.vue";
import MailList from "./views/MailList.vue";
import MailThread from "./views/MailThread.vue";
import { draftConfig, readDraft } from "./lib/draft";
import { readMessage, senderLabel } from "./lib/config";
import { roleOf } from "./lib/folders";
import { parseMailto } from "./lib/mailto";
import { searchContacts, sendInvitation } from "./lib/contacts";
import { findInMail, isPlaceInMail, markMail, showInMail } from "./lib/finder";
import { messageOf, navigatorFor, showInThread, targetOf } from "./lib/navigators";
import { isUpstream, revealUpstream, searchUpstream } from "./lib/upstream";
import { manifest } from "../manifest.js";
import type {
    ContainerContext,
    ContainerSearchHit,
    ContainerTypeImpl,
    NotePlugin,
    SearchScope
} from "@note/plugin-api";
import { CONTENT, writeShared } from "@note/editor-document";
import { everyChild } from "@note/plugin-api";
import type { Component } from "vue";
import "./style.css";

/**
 * Mail in the browser (§7.6). The five types the manifest declares, every one of which has a view.
 *
 * An **account** is the mail client: the rail of folders, the list, and the conversation beside it. A
 * **folder** is a searchable list of threads — the middle column of that account view, and a place of
 * its own when opened from the tree. A **thread** is the conversation with a composer, and a
 * **message** is one mail; the last of those exists mostly so that a mail found through search, or
 * embedded in somebody's notes, has something to be.
 *
 * `toText` matters more here than in most plugins: it is what the agent reads, and mail is the thing
 * people most want to ask an agent about. Every type answers with what it honestly has — a folder
 * with the subjects in it, a message with its headers and its body.
 */

/** The markdown of a message, from the CRDT document the service wrote through the platform. */
async function bodyOf(ctx: ContainerContext, containerId: string): Promise<string> {
    const handle = await ctx.document(containerId);
    await handle.ready;
    return handle.doc.getText(CONTENT).toString();
}

/**
 * The account, a thread and a draft take a container dropped into their **middle**, the way a document
 * does (`acceptsEmbeds`): it goes into the mail being written, and only a strip along the border
 * splits the pane. Without it the pane owned its own body, so a document dragged onto a conversation
 * offered to open a tab and nothing else — the reply's frame never appeared, because the drag never
 * reached it. The parts of these views that are lists rather than mail refuse the drop, and the pane
 * takes it back and opens what was dragged.
 */
/**
 * Finding the words **in a mail that is on screen**, which four of the five types can do (ADR 0059).
 *
 * Shared because it is the same answer wherever the reading pane is drawn — inside the account, inside
 * a folder opened on its own, inside a conversation in a tab, inside one mail. What differs is which
 * scope claims it, and that is `searchContext`'s.
 *
 * Called for the claimed scope and no other, so the four thousand mails under an account stay the
 * index's question. Async only because the seam is: the body was rendered into the tree before
 * anybody pressed `Ctrl+F`, and `lib/finder.ts` reads it out of there.
 */
const findsInDrawnMail = {
    async *search(_ctx: ContainerContext, request): AsyncGenerator<ContainerSearchHit> {
        for (const hit of findInMail(request.scope, request.query)) {
            if (request.signal.aborted) {
                return;
            }
            yield hit;
        }
    },
    /** What stays lit while the query lives, which is the same walk over the same bodies. */
    markHits(_ctx: ContainerContext, marks): void {
        markMail(marks.hits, marks.active);
    }
} satisfies Pick<ContainerTypeImpl, "search" | "markHits">;

/** One scope, this container, answered here: what a view that *is* one conversation or one mail says. */
function findsInItself(ctx: ContainerContext): SearchScope[] {
    return [{ containerId: ctx.containerId, label: ctx.container.value.title, answeredHere: true }];
}

/** A new, unsent message in this account's drafts folder, addressed as given. Answers its id. */
async function newDraft(
    ctx: ContainerContext,
    fields: { to: string[]; cc: string[]; subject: string }
): Promise<string> {
    const children = await everyChild(ctx.containers, ctx.containerId);
    const drafts = children.find((child) => child.type === "mail-folder" && roleOf(child) === "drafts");
    if (!drafts) {
        throw new Error("This account has no drafts folder to put a new message in.");
    }
    const draft = await ctx.containers.create({
        type: "mail-draft",
        parentId: drafts.id,
        title: fields.subject || "New message",
        config: draftConfig({
            mode: "new",
            to: fields.to,
            cc: fields.cc,
            subject: fields.subject,
            inReplyTo: "",
            references: [],
            answering: null,
            attachmentIds: [],
            quoteOnSend: false,
            queuedAt: null,
            sending: null
        })
    });
    return draft.id;
}

const account: ContainerTypeImpl = {
    type: "mail-account",
    render(): Component {
        return MailAccount;
    },

    /**
     * Something shared from another app becomes a **new message** in this account's drafts: the
     * sharing app's subject as the subject, the text as the body, each file embedded — which a send
     * exports as an attachment. Nobody is addressed and nothing is sent; the draft opens for that.
     */
    async acceptShare(content, ctx) {
        const subject = content.subject?.trim() ?? "";
        const draft = await newDraft(ctx, { to: [], cc: [], subject });
        // The subject is the subject here, so it is not also the body's first line.
        const text = subject && content.text.startsWith(subject) ? content.text.slice(subject.length) : content.text;
        await writeShared(ctx, draft, { ...content, text });
        return { open: draft };
    },
    /**
     * A `mailto:` link anywhere in Note starts a new message from this account — addressed, with the
     * subject and body the link carries — and opens it. Nothing is sent. With more than one account,
     * the shell asks the most recently changed first.
     */
    links: {
        claims: () => ["mailto:"],
        async open(url, ctx) {
            const fields = parseMailto(url);
            if (!fields) {
                return undefined;
            }
            const draft = await newDraft(ctx, fields);
            if (fields.body.trim()) {
                await writeShared(ctx, draft, { text: fields.body, files: [] });
            }
            return draft;
        }
    },
    /**
     * The folder list, each marked with what the server declares it is for.
     *
     * The name will not say: it is `Drafts`, `Entwürfe` or `INBOX.Drafts`, and an agent told to put a
     * new mail in the drafts folder picked `INBOX` for want of knowing which one that was.
     */
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 200 });
        const folders = page.items.map((folder) => {
            const role = roleOf(folder);
            return role ? `${folder.title} (${role})` : folder.title;
        });
        return [ctx.container.value.title, ...folders].join("\n");
    },
    /**
     * Showing a mail somebody found somewhere else (ADR 0028).
     *
     * The manifest declares `openCapture` on this type, so a hit anywhere beneath an account — a
     * mail, a conversation, a folder, an attachment — opens the **client** rather than the container
     * itself, and is then handed here. A mirrored mail opened on its own is a message with no folder
     * around it, no conversation above it and nothing to reply with; this is what makes clicking a
     * search result land in the mailbox instead.
     *
     * Where it goes comes out of the hit's own ancestry, which the server populates so a result list
     * can draw a breadcrumb without a request per hit — so nothing is fetched to answer this.
     *
     * `false` when the view cannot show it: a pane too narrow to hold a list, a folder nested inside
     * another one and so not on the rail. The shell then opens the mail in a tab of its own, which is
     * what happened before any of this existed and is still a reasonable answer.
     */
    async reveal(ctx, hit): Promise<boolean> {
        const navigator = navigatorFor(ctx);
        if (!navigator) {
            return false;
        }
        // A place inside a mail this view has drawn (ADR 0059): scroll to the words rather than
        // opening the mail that is already open. `false` falls through to the rest of this, which
        // expands the message and lands on it — the right answer for a mail collapsed since the search.
        if (isPlaceInMail(hit.locator) && showInMail(hit.locator)) {
            return true;
        }
        // A hit from the mail server rather than from the index (ADR 0062). It has no container yet,
        // so showing it means fetching it first.
        if (isUpstream(hit.locator)) {
            return revealUpstream(ctx, hit.locator, navigator.reveal);
        }
        const target = targetOf(hit);
        return target ? navigator.reveal(target) : false;
    },
    ...findsInDrawnMail,
    /**
     * And what the mail *server* has, which the index cannot know about (ADR 0062).
     *
     * `searchUpstream` rather than `search`: the platform's index is still the first answer and is
     * still the right one — it is instant, ranked, and covers what has been mirrored. This is the
     * second half, appended, for the mail that was never copied here.
     */
    searchUpstream,
    /**
     * **The mail on screen first** (ADR 0059).
     *
     * An account is one container holding every folder, so `Ctrl+F` here used to rank the mail in the
     * reading pane exactly as it ranked one from four thousand in a folder nobody has opened — and the
     * five places inside its body were that one row. The view is what knows which mail that is.
     */
    searchContext(ctx) {
        return navigatorFor(ctx)?.scopes?.();
    },
    capabilities: [searchContacts, sendInvitation],
    acceptsEmbeds: true
};

const folder: ContainerTypeImpl = {
    type: "mail-folder",
    render(): Component {
        return MailList;
    },
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 200 });
        return [ctx.container.value.title, ...page.items.map((thread) => thread.title)].join("\n");
    },
    /**
     * The same, one level in: a mail found by searching **this folder** opens beside the list rather
     * than in a tab of its own.
     *
     * This type does not capture — where two capturing claims nest the outermost wins, and a folder
     * is a place in a mailbox rather than a smaller one. `reveal` is a different question from
     * capture and is worth answering anyway: it is what a panel attached to *this* container calls,
     * and the panel exists whether anything captures or not.
     */
    async reveal(ctx, hit): Promise<boolean> {
        const navigator = navigatorFor(ctx);
        if (!navigator) {
            return false;
        }
        if (isPlaceInMail(hit.locator) && showInMail(hit.locator)) {
            return true;
        }
        if (isUpstream(hit.locator)) {
            return revealUpstream(ctx, hit.locator, navigator.reveal);
        }
        const target = targetOf(hit);
        return target ? navigator.reveal(target) : false;
    },
    ...findsInDrawnMail,
    /** The same, narrowed to this mailbox: the service reads the folder's own `path` (ADR 0062). */
    searchUpstream,
    /** And the same question about where to look, one level in: the mail on screen, then this folder. */
    searchContext(ctx) {
        return navigatorFor(ctx)?.scopes?.();
    }
};

const thread: ContainerTypeImpl = {
    type: "mail-thread",
    render(): Component {
        return MailThread;
    },
    /**
     * The whole conversation, in order, each message headed by who sent it and when.
     *
     * This is what an agent asked to "summarise this thread" receives, so it has to read like a
     * transcript rather than like a database dump — the headers are a line, not a table.
     */
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 200 });
        const parts: string[] = [ctx.container.value.title];
        for (const message of page.items) {
            const info = readMessage(message);
            const body = await bodyOf(ctx, message.id).catch(() => "");
            parts.push(`\n${senderLabel(info)} — ${info.date}\n${body}`);
        }
        return parts.join("\n");
    },
    /**
     * A conversation showing one of its own messages.
     *
     * A thread opens with its last mail expanded and the rest as one line each, so a hit in the third
     * of eight is behind a collapsed row: the panel says it found something and the conversation
     * shows no sign of it. This expands that mail and scrolls to it.
     */
    reveal(ctx, hit): boolean {
        if (isPlaceInMail(hit.locator) && showInMail(hit.locator)) {
            return true;
        }
        const message = messageOf(hit);
        return message !== undefined && showInThread(ctx.containerId, message);
    },
    /**
     * A conversation in a tab searches **itself**: the messages it has expanded.
     *
     * A thread opens with its last mail open and the rest as one line each, so this covers what is on
     * screen and the index covers the rest — every message is a container of its own, and the folder
     * above this one is where they turn up.
     */
    searchContext: findsInItself,
    ...findsInDrawnMail,
    acceptsEmbeds: true
};

const message: ContainerTypeImpl = {
    type: "mail-message",

    /**
     * A search result for a mail is drawn as a **mail** (ADR 0059).
     *
     * On the type rather than on the account, because a row is drawn by whoever declared the hit's
     * type: a search under a folder returns mails, drawings and documents at once, and this is the
     * plugin that knows what a mail looks like. The shell's row would leave out the sender, which is
     * very often the thing being searched for.
     */
    renderHit: MailHitRow,
    render(): Component {
        return MailBodyOnly;
    },
    /** One mail in a tab: `Ctrl+F` in it is a find bar over the body in front of the reader. */
    searchContext: findsInItself,
    ...findsInDrawnMail,
    /** And clicking one of those is a scroll inside the mail, not a second copy of it in a new tab. */
    reveal(_ctx, hit): boolean {
        return isPlaceInMail(hit.locator) ? showInMail(hit.locator) : false;
    },
    async toText(ctx): Promise<string> {
        const info = readMessage(ctx.container.value);
        const body = await bodyOf(ctx, ctx.containerId).catch(() => "");
        const header = [
            `From: ${senderLabel(info)}${info.from && info.fromName ? ` <${info.from}>` : ""}`,
            info.to.length > 0 ? `To: ${info.to.join(", ")}` : "",
            info.cc.length > 0 ? `Cc: ${info.cc.join(", ")}` : "",
            `Date: ${info.date}`,
            `Subject: ${ctx.container.value.title}`
        ]
            .filter(Boolean)
            .join("\n");
        return `${header}\n\n${body}`;
    }
};

/**
 * An unsent mail. Its view is the composer, in a tab exactly as it is inside the conversation.
 *
 * `toText` says so first, because that is the one thing about a draft the agent must not get wrong: it
 * is a mail that has **not** been sent, and a summary of a thread that reads it as a message would be
 * telling somebody they replied when they did not.
 */
const draft: ContainerTypeImpl = {
    type: "mail-draft",
    render(): Component {
        return MailDraftView;
    },
    async toText(ctx): Promise<string> {
        const fields = readDraft(ctx.container.value);
        const body = await bodyOf(ctx, ctx.containerId).catch(() => "");
        const header = [
            "Unsent draft",
            fields.to.length > 0 ? `To: ${fields.to.join(", ")}` : "",
            fields.cc.length > 0 ? `Cc: ${fields.cc.join(", ")}` : "",
            `Subject: ${fields.subject || ctx.container.value.title}`
        ]
            .filter(Boolean)
            .join("\n");
        return `${header}\n\n${body}`;
    },
    acceptsEmbeds: true
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [account, folder, thread, message, draft]
};

export default plugin;
