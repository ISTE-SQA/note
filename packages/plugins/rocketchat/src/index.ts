import ChatHitRow from "./components/ChatHitRow.vue";
import ChatView from "./views/ChatView.vue";
import { isUpstream, revealUpstream, searchUpstream } from "./lib/upstream";
import { navigatorFor } from "./lib/navigators";
import Conversation from "./views/Conversation.vue";
import DraftView from "./views/DraftView.vue";
import MessageView from "./views/MessageView.vue";
import UserView from "./views/UserView.vue";
import { readMessage, readRoom, speakerName } from "./lib/config";
import { searchContacts, sendInvitation } from "./lib/contacts";
import { startPresence } from "./lib/presence";
import { manifest } from "../manifest.js";
import { CONTENT, writeShared } from "@note/editor-document";
import { createDraft, listDrafts, readSending } from "./lib/draft";
import { everyChild } from "@note/plugin-api";
import type { ContainerContext, ContainerTypeImpl, NotePlugin, PluginContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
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
/**
 * How many messages of a room a text projection reads bodies for. See the room's `toText`: the
 * listing is complete, this bounds the reading.
 */
const transcriptLimit = 300;

const server: ContainerTypeImpl = {
    type: "rocketchat-server",
    render(): Component {
        return ChatView;
    },
    async toText(ctx): Promise<string> {
        const sections = await everyChild(ctx.containers, ctx.containerId);
        const lines: string[] = [ctx.container.value.title];
        for (const section of sections) {
            lines.push(`\n${section.title}`);
            const rooms = await everyChild(ctx.containers, section.id);
            lines.push(...rooms.map((room) => `  ${room.title}`));
        }
        return lines.join("\n");
    },
    /**
     * Showing a message somebody found somewhere else (ADR 0028).
     *
     * The manifest declares `openCapture` on this type, so a hit anywhere beneath a server opens
     * the **client** and is then handed here. The room comes out of the hit's own ancestry — the
     * server populates it so a result list can draw a breadcrumb without a request per hit, and it
     * is the same list capture was resolved from, so nothing extra is fetched to answer this.
     *
     * `false` when the view cannot show it — a message the mirror has never fetched, a room that has
     * gone — and the shell then opens the message in a tab, which is what happened before any of this
     * existed and is still a reasonable answer.
     */
    async reveal(ctx, hit): Promise<boolean> {
        const navigator = navigatorFor(ctx);
        if (!navigator) {
            return false;
        }
        // A hit from the chat server rather than from the index (ADR 0062). It has no container yet,
        // so showing it means fetching it first.
        if (isUpstream(hit.locator)) {
            return revealUpstream(ctx, hit.locator, navigator);
        }
        // A **room**: selecting it is the whole of showing it, and it has no channel above it.
        if (hit.type === "rocketchat-channel") {
            return navigator.reveal(hit.containerId, undefined);
        }
        // A **message** or a draft: the nearest channel above it, and then the scroll. A reverse walk
        // rather than `findLast`, which needs a newer lib target than this package builds against.
        const path = hit.path ?? [];
        let room: string | undefined;
        for (let index = path.length - 1; index >= 0; index -= 1) {
            if (path[index]!.type === "rocketchat-channel") {
                room = path[index]!.id;
                break;
            }
        }
        if (!room) {
            // A person, a section, a file under a message: nothing this view navigates by. The shell
            // opens it in a tab of its own, beside the client that capture has already put up.
            return false;
        }
        return navigator.reveal(room, hit.containerId);
    },
    /**
     * And what the chat *server* has, which the index cannot know about (ADR 0062).
     *
     * `searchUpstream` rather than `search`: the platform's index is still the first answer and is
     * still the right one — it is instant, ranked, and covers what has been mirrored. This is the
     * second half, appended, for the years of a room that were never paged back to.
     */
    searchUpstream,
    /**
     * **Prefer the room on screen** (ADR 0059).
     *
     * A server is one container holding every room, so `Ctrl+F` here used to rank a message in the
     * conversation the reader is looking at exactly as it ranked one from a channel nobody has opened
     * this year. The view is what knows which room that is, so the question goes there.
     */
    searchContext(ctx) {
        return navigatorFor(ctx)?.scopes?.();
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
        const rooms = await everyChild(ctx.containers, ctx.containerId);
        return [ctx.container.value.title, ...rooms.map((room) => room.title)].join("\n");
    },
    /**
     * A section draws the whole client with one of the three groups in it, so a hit found here is
     * shown the same way the server shows one — the same view, the same navigator, the same question.
     */
    reveal: server.reveal,
    /** And the same upstream, narrowed: the service searches the rooms in *this* group (ADR 0062). */
    searchUpstream,
    /** And the same question about where to look: it is the same view, with one section on the rail. */
    searchContext: server.searchContext,
    acceptsEmbeds: true
};

const channel: ContainerTypeImpl = {
    type: "rocketchat-channel",
    render(): Component {
        return Conversation;
    },

    /**
     * Something shared from another app becomes a **draft** in this room — the text, and each file
     * embedded, uploaded with the message when it goes — and the room opens with it in the box. The
     * send button is the person's.
     *
     * An empty draft the room already has is used rather than a second one made: the composer makes
     * one the moment it is tapped, and it is the draft the box is showing, so the share lands where
     * the person will look. The room is what opens, not the draft on its own, which has no
     * conversation around it.
     */
    async acceptShare(content, ctx) {
        const room = ctx.containerId;
        const unsent = (await listDrafts(ctx, room, "")).filter((candidate) => !readSending(candidate));
        let draft: Container | undefined;
        for (const candidate of unsent) {
            const handle = await ctx.document(candidate.id);
            await handle.ready;
            if (handle.doc.getText(CONTENT).toString().trim() === "") {
                draft = candidate;
                break;
            }
        }
        draft ??= await createDraft(ctx, room, "");
        await writeShared(ctx, draft.id, content);
        return { open: room };
    },
    /**
     * The same, one level in: a message found by searching **this room** scrolls the transcript
     * rather than opening the message in a tab beside it.
     *
     * This type does not capture — where two capturing claims nest the outermost wins, so declaring
     * it here would change nothing, and a channel is a room in a RocketChat rather than a smaller
     * one. `reveal` is a different question from capture and is worth answering anyway: it is what a
     * panel attached to *this* container calls, and the panel exists whether anything captures or not.
     */
    async reveal(ctx, hit): Promise<boolean> {
        const navigator = navigatorFor(ctx);
        if (!navigator) {
            return false;
        }
        if (isUpstream(hit.locator)) {
            return revealUpstream(ctx, hit.locator, navigator);
        }
        return navigator.reveal(undefined, hit.containerId);
    },
    /** The same, narrowed to this room: the service reads the container's own `channelId` (ADR 0062). */
    searchUpstream,
    /**
     * The conversation as a transcript: who said what, in order, with the replies under what they
     * answer.
     *
     * This is what the agent is given when somebody asks it about a room, so it reads the way a
     * person would read it back rather than as a list of rows — and the threading is kept, because a
     * flattened thread is four people appearing to talk past each other.
     */
    async toText(ctx): Promise<string> {
        /**
         * **The one place here that stays bounded, and therefore has to say so.**
         *
         * Everything else in this plugin takes every page, because a listing that stops is a wrong
         * listing wearing a right one's clothes. A busy room is where that turns around: its
         * transcript is not a few hundred rows but a hundred thousand, and reading them all would
         * spend the reader's whole character budget before reaching anything recent.
         *
         * Two things follow, and the old shape got both wrong. The **listing** is taken in full,
         * because it is cheap — ids and config, five hundred to a request — and it is the only way to
         * know which messages are the recent ones: `children` pages in *tree order*, so asking for
         * three hundred returned the room's **oldest** three hundred, sorted convincingly by date
         * afterwards. An agent reading a busy room got its opening and nothing since. What is bounded
         * is the part that actually costs: one `bodyOf` per message.
         *
         * And the cut is written into the text, where the reader is, rather than left to be inferred
         * from a transcript that begins abruptly. A bound somebody can see is a decision; the same
         * bound in silence is the bug.
         */
        const children = await everyChild(ctx.containers, ctx.containerId);
        const info = readRoom(ctx.container.value);
        const lines: string[] = [`${info.kind === "d" ? "" : "#"}${ctx.container.value.title}`];
        if (info.topic) {
            lines.push(info.topic);
        }

        const everything = children
            .filter((item) => item.type === "rocketchat-message")
            .map((container) => ({ container, info: readMessage(container) }))
            .sort((left, right) => Date.parse(left.info.at) - Date.parse(right.info.at));
        if (everything.length > transcriptLimit) {
            lines.push(
                `(the most recent ${transcriptLimit} of ${everything.length} messages; the earlier ones are not shown)`
            );
        }
        const messages = everything.slice(-transcriptLimit);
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

    /**
     * A search result for a message is drawn as a **message** (ADR 0059).
     *
     * On the type rather than on the room, because a row is drawn by whoever declared the hit's type:
     * a search under a folder that happens to contain a chat returns mails, documents and messages at
     * once, and this is the plugin that knows what a message looks like.
     *
     * The shell's own row would print the message twice — its title *is* its first line — and leave
     * out who said it, which is what somebody scanning chat results is reading by.
     */
    renderHit: ChatHitRow,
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
        const people = await everyChild(ctx.containers, ctx.containerId);
        return [ctx.container.value.title, ...people.map((entry) => entry.title)].join("\n");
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

let stopPresence: (() => void) | undefined;

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [server, group, channel, message, draft, people, person],
    /**
     * From the moment the shell loads, not from the first chat opened: whether this person looks
     * present to their colleagues depends on Note being open, not on which tab is (`lib/presence.ts`).
     */
    activate(ctx: PluginContext): void {
        stopPresence = startPresence(ctx);
    },
    deactivate(): void {
        stopPresence?.();
        stopPresence = undefined;
    }
};

export default plugin;
