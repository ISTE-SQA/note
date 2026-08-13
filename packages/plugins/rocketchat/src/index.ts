import ChannelView from "./ChannelView.vue";
import MessageView from "./MessageView.vue";
import { readMessage } from "./config";
import { manifest } from "../manifest.js";
import { CONTENT } from "@note/editor-document";
import type { ContainerContext, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";
import "./style.css";

/**
 * RocketChat in the browser (§7.7). A server is structural — the channels under it are its whole
 * content — a channel is the conversation, and a message is one thing somebody said.
 *
 * A message has a view of its own because it is a container like any other: it turns up in search,
 * it can be embedded in a document, and "the thing Anna said about the deployment" is exactly the
 * sort of thing people paste into notes.
 */

async function bodyOf(ctx: ContainerContext, containerId: string): Promise<string> {
    const handle = await ctx.document(containerId);
    await handle.ready;
    return handle.doc.getText(CONTENT).toString();
}

const server: ContainerTypeImpl = {
    type: "rocketchat-server",
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 200 });
        return [ctx.container.value.title, ...page.items.map((channel) => `#${channel.title}`)].join("\n");
    }
};

const channel: ContainerTypeImpl = {
    type: "rocketchat-channel",
    render(): Component {
        return ChannelView;
    },
    /**
     * The conversation as a transcript: who said what, in order.
     *
     * This is what the agent is given when somebody asks it about a channel, so it reads the way a
     * person would read it back — a name, a time, and the words — rather than as a list of rows.
     */
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 300 });
        const lines: string[] = [`#${ctx.container.value.title}`];
        for (const message of page.items) {
            const info = readMessage(message);
            const text = await bodyOf(ctx, message.id).catch(() => "");
            lines.push(`${info.authorName || "someone"} (${info.at}): ${text}`);
        }
        return lines.join("\n");
    }
};

const message: ContainerTypeImpl = {
    type: "rocketchat-message",
    render(): Component {
        return MessageView;
    },
    async toText(ctx): Promise<string> {
        const info = readMessage(ctx.container.value);
        const text = await bodyOf(ctx, ctx.containerId).catch(() => "");
        return `${info.authorName || "someone"} (${info.at}): ${text}`;
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [server, channel, message]
};

export default plugin;
