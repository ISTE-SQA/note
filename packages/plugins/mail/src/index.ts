import MailBodyOnly from "./MailMessage.vue";
import MailList from "./MailList.vue";
import MailThread from "./MailThread.vue";
import { readMessage, senderLabel } from "./config";
import { manifest } from "../manifest.js";
import type { ContainerContext, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import { CONTENT } from "@note/editor-document";
import type { Component } from "vue";
import "./style.css";

/**
 * Mail in the browser (§7.6). The four types the manifest declares, three of which have a view.
 *
 * An **account** has none: it is structural, a place in the tree whose whole content is the folders
 * under it. A **folder** is a searchable list of threads, a **thread** is the conversation with a
 * composer, and a **message** is one mail — the last of those exists mostly so that a mail found
 * through search, or embedded in somebody's notes, has something to be.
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

const account: ContainerTypeImpl = {
    type: "mail-account",
    // Structural: the shell expands it rather than opening it, and never asks for `full`. It is
    // declared here anyway so that an embed of an account in a document has something to draw.
    render(): Component {
        return MailList;
    },
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 200 });
        return [ctx.container.value.title, ...page.items.map((folder) => folder.title)].join("\n");
    }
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
    }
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

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [account, folder, thread, message]
};

export default plugin;
