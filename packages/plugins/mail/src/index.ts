import MailAccount from "./views/MailAccount.vue";
import MailBodyOnly from "./views/MailMessage.vue";
import MailDraftView from "./views/MailDraftView.vue";
import MailList from "./views/MailList.vue";
import MailThread from "./views/MailThread.vue";
import { readDraft } from "./lib/draft";
import { readMessage, senderLabel } from "./lib/config";
import { searchContacts, sendInvitation } from "./lib/contacts";
import { manifest } from "../manifest.js";
import type { ContainerContext, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import { CONTENT } from "@note/editor-document";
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
const account: ContainerTypeImpl = {
    type: "mail-account",
    render(): Component {
        return MailAccount;
    },
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 200 });
        return [ctx.container.value.title, ...page.items.map((folder) => folder.title)].join("\n");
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
    acceptsEmbeds: true
};

const message: ContainerTypeImpl = {
    type: "mail-message",
    render(): Component {
        return MailBodyOnly;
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
