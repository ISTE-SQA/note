import ChatView from "./views/ChatView.vue";
import Conversation from "./views/Conversation.vue";
import DraftView from "./views/DraftView.vue";
import MessageView from "./views/MessageView.vue";
import UserView from "./views/UserView.vue";
import { readMessage, readRoom, speakerName } from "./lib/config";
import { searchContacts, sendInvitation } from "./lib/contacts";
import { manifest } from "../manifest.js";
import { CONTENT } from "@note/editor-document";
import type { ContainerContext, ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";
import "./style.css";

/**
 * RocketChat in the browser (§7.7). Four types, and all four have a view:
 *
 * - a **server** is the whole client — the rail of rooms and the conversation beside it;
 * - a **section** (discussions, channels, direct messages) is the same view with one of the three in
 *   it, which is what makes the folders in the tree worth opening rather than only worth expanding;
 * - a **room** is the conversation on its own, which is what a tab of one is;
 * - a **message** is one thing somebody said, because it is a container like any other: it turns up
 *   in search, it can be embedded in a document, and "the thing Anna said about the deployment" is
 *   exactly the sort of thing people paste into notes.
 */

async function bodyOf(ctx: ContainerContext, containerId: string): Promise<string> {
    const handle = await ctx.document(containerId);
    await handle.ready;
    return handle.doc.getText(CONTENT).toString();
}

/**
 * The chat surfaces take a container dropped into their **middle**, the way a document does
 * (`acceptsEmbeds`): it goes into the message being written here, and only a strip along the border
 * splits the pane. Without it the pane owned its own body, so a document dragged onto a conversation
 * offered to open a tab and nothing else — the composer's frame never appeared, because the drag
 * never reached it.
 */
const server: ContainerTypeImpl = {
    type: "rocketchat-server",
    render(): Component {
        return ChatView;
    },
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 100 });
        const lines: string[] = [ctx.container.value.title];
        for (const section of page.items) {
            lines.push(`\n${section.title}`);
            const rooms = await ctx.containers.children(section.id, { limit: 300 });
            lines.push(...rooms.items.map((room) => `  ${room.title}`));
        }
        return lines.join("\n");
    },
    capabilities: [searchContacts, sendInvitation],
    acceptsEmbeds: true
};

const group: ContainerTypeImpl = {
    type: "rocketchat-group",
    render(): Component {
        return ChatView;
    },
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 300 });
        return [ctx.container.value.title, ...page.items.map((room) => room.title)].join("\n");
    },
    acceptsEmbeds: true
};

const channel: ContainerTypeImpl = {
    type: "rocketchat-channel",
    render(): Component {
        return Conversation;
    },
    /**
     * The conversation as a transcript: who said what, in order, with the replies under what they
     * answer.
     *
     * This is what the agent is given when somebody asks it about a room, so it reads the way a
     * person would read it back rather than as a list of rows — and the threading is kept, because a
     * flattened thread is four people appearing to talk past each other.
     */
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 300 });
        const info = readRoom(ctx.container.value);
        const lines: string[] = [`${info.kind === "d" ? "" : "#"}${ctx.container.value.title}`];
        if (info.topic) {
            lines.push(info.topic);
        }

        const messages = page.items
            .filter((item) => item.type === "rocketchat-message")
            .map((container) => ({ container, info: readMessage(container) }))
            .sort((left, right) => Date.parse(left.info.at) - Date.parse(right.info.at));
        const replies = new Map<string, typeof messages>();
        for (const message of messages.filter((entry) => entry.info.threadId)) {
            const thread = replies.get(message.info.threadId) ?? [];
            thread.push(message);
            replies.set(message.info.threadId, thread);
        }

        for (const message of messages.filter((entry) => !entry.info.threadId)) {
            const text = await bodyOf(ctx, message.container.id).catch(() => "");
            lines.push(`${speakerName(message.info)} (${message.info.at}): ${text}`);
            for (const reply of replies.get(message.info.messageId) ?? []) {
                const replyText = await bodyOf(ctx, reply.container.id).catch(() => "");
                lines.push(`    ↳ ${speakerName(reply.info)} (${reply.info.at}): ${replyText}`);
            }
        }
        return lines.join("\n");
    },
    acceptsEmbeds: true
};

const message: ContainerTypeImpl = {
    type: "rocketchat-message",
    render(): Component {
        return MessageView;
    },
    async toText(ctx): Promise<string> {
        const info = readMessage(ctx.container.value);
        const text = await bodyOf(ctx, ctx.containerId).catch(() => "");
        return `${speakerName(info)} (${info.at}): ${text}`;
    }
};

/**
 * A message that has not been sent. Its view is the room's own composer, holding this draft.
 *
 * `toText` says "unsent" first, because that is the one thing about a draft the agent must not get
 * wrong: a transcript that read it as a message would be telling somebody they had said something
 * they have not.
 */
const draft: ContainerTypeImpl = {
    type: "rocketchat-draft",
    render(): Component {
        return DraftView;
    },
    async toText(ctx): Promise<string> {
        const text = await bodyOf(ctx, ctx.containerId).catch(() => "");
        return `Unsent draft: ${text}`;
    },
    acceptsEmbeds: true
};

/**
 * The people on a server, and one of them.
 *
 * A person has a view because a person is somebody you look up: their face, their handle, what they
 * are doing, and the way to start talking to them. `toText` is what the agent and the exporter read,
 * so it says the same things in the same order.
 */
const people: ContainerTypeImpl = {
    type: "rocketchat-people",
    async toText(ctx): Promise<string> {
        const page = await ctx.containers.children(ctx.containerId, { limit: 500 });
        return [ctx.container.value.title, ...page.items.map((entry) => entry.title)].join("\n");
    }
};

const person: ContainerTypeImpl = {
    type: "rocketchat-user",
    render(): Component {
        return UserView;
    },
    async toText(ctx): Promise<string> {
        const config = (ctx.container.value.config as Record<string, unknown> | null) ?? {};
        const text = (key: string): string => (typeof config[key] === "string" ? (config[key] as string) : "");
        return [
            `${text("name") || text("username")} (@${text("username")})`,
            `Status: ${text("status") || "offline"}${text("statusText") ? ` — ${text("statusText")}` : ""}`,
            text("email") ? `Mail: ${text("email")}` : ""
        ]
            .filter(Boolean)
            .join("\n");
    }
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [server, group, channel, message, draft, people, person]
};

export default plugin;
