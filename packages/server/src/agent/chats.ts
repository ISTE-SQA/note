import {
    linkChatNode,
    readChatActivePath,
    readChatMeta,
    readChatNode,
    readChatTranscript,
    writeChatMeta,
    writeChatNode,
    writeChatSteps,
    type ChatMeta
} from "@note/container-model";
import {
    type AgentMode,
    type ChatNodeStatus,
    type Chat,
    type ChatNode,
    type ChatStep,
    type ChatSummary,
    type ChatTranscript,
    type CreateChatRequest,
    type UpdateChatRequest
} from "@note/protocol";
import { toPlainText } from "@note/editor-model";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { LoroDoc } from "loro-crdt";
import type { AuthService } from "../auth/service.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerService } from "../containers/service.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { containers, users } from "../db/schema.js";
import { badRequest, conflict, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { ContentWriter } from "../containers/content.js";
import { ChatMessageProjection } from "./message-projection.js";

/**
 * The chat transcript: a **tree of messages** in the chat container's own Loro document
 * (ADR 0009 as amended, `chat@1`).
 *
 * The tree is the whole design. A linear list would make an edited prompt either destroy the answer
 * it produced or duplicate the conversation; a tree makes it a *sibling*, and the `< 1/2 >` switcher
 * everybody knows from ChatGPT is then a pointer flip rather than a rewrite. Three operations fall
 * out of that shape and nothing else is needed:
 *
 *  - **send** — insert a node under a parent, and make it that parent's active child;
 *  - **switch** — bend one `activeChildId` pointer to a sibling;
 *  - **fork** — copy the active path down to a node into a *new* chat container, and carry on there.
 *
 * The active conversation is what you get by following `activeChildId` from the chat's root. Every
 * node is kept, so nothing a person said is ever thrown away by an edit.
 *
 * ### Where it is stored, and why that changed
 *
 * It was two SQL tables, the one deliberate exception to "content lives in
 * a Loro document". ADR 0009 gave two reasons and neither survived: streaming would have been a write
 * per token — but ADR 0009 already moved the durable write to the **round boundary**, which is the
 * cadence this document has — and the shapes a transcript needs would have been modelled inside a
 * CRDT with no opinion about them, which `workflow@1` has since done for a server-authored pointer
 * graph. So a chat is now a container whose content is `chat@1`, like everything else.
 *
 * Two consequences worth naming, because they are the price:
 *
 *  - **The platform is the only writer.** A content document is writable by anybody holding `edit`,
 *    which on a shared chat would be a licence to rewrite somebody else's questions. The type is
 *    `serverAuthored`, and `ws/sync.ts` refuses an `update` frame for one — the guarantee ADR 0009
 *    got from there being no route is now a rule instead of an absence.
 *  - **A step is its own key.** See `chat-document.ts`: the rail is written once per round, and one
 *    growing array value would make a turn quadratic in its own rounds.
 */

/** The container type a chat is. Core, not a plugin — the agent is a platform feature. */
const chatContainerType = "chat";

/** What the folder made on first use is called. It is an ordinary directory; only the name is ours. */
const chatHomeTitle = "Chats";
const chatHomeType = "directory";

/** What a chat is called before its first prompt names it. */
const untitledChat = "New chat";

/** How much of the first prompt becomes the container's title. */
const titleChars = 60;

/**
 * What a chat is called the moment its first prompt is stored: that prompt's first line, clipped.
 *
 * Only ever the name it has **while the first answer is being written**. Once that answer settles the
 * model names the conversation (`AgentRuntime.nameChat`), and this is what tells that step the name is
 * still the provisional one rather than one somebody chose.
 *
 * The prompt is markdown: it is written in the document editor, so it can carry a reference to
 * a container, and `!embed[019ff8e2-…]{mode=link}` is a uuid nobody wants as the name of their
 * conversation. `toPlainText` is the projection that already answers "what does this say" — it drops
 * an embed entirely, because the container it names is titled elsewhere.
 */
export function firstPromptTitle(prompt: string): string {
    const line = toPlainText(prompt).trim().split("\n")[0] ?? "";
    return line.length > titleChars ? `${line.slice(0, titleChars).trimEnd()}…` : line;
}

/** A prompt to store: the node's place in the tree, what was written, by whom, and what was open. */
export interface AppendUserNode {
    id: string;
    parentId: string | null;
    content: string;
    context: string[];
    /** Who wrote it (security review 2026-12-14 M13); a shared chat's prompts are not all one person's. */
    authorId: string;
}

export interface AppendAgentNode {
    id: string;
    parentId: string;
    content: string;
    steps: ChatStep[];
    /**
     * `running` and `awaiting` are what an unfinished turn is stored as (ADR 0009): the node is
     * written when the turn starts and updated at every round, so a reload mid-answer shows what
     * there is so far rather than a prompt with nothing under it.
     */
    status: ChatNodeStatus;
    model: string | null;
    error: string | null;
}

/** The chat container and its message tree: create, read, send, switch and fork (see the file comment). */
export class ChatService {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly containers: ContainerService,
        private readonly crdt: CrdtService,
        // For `defaultChatFolderId`: where a chat with no place of its own goes is a per-user
        // preference now, not a container type.
        private readonly users: AuthService,
        /** So a window with the conversation open sees the turn land rather than waiting for a reload. */
        private readonly publish: (containerId: string, payload: Uint8Array) => void,
        private readonly log: Logger
    ) {
        this.messages = new ChatMessageProjection(db, containers, crdt, log);
        // The projection writes `containerId` onto the node it just filed, which is a change to the
        // transcript like any other and has to reach the window that is watching it.
        this.messages.publish = publish;
    }

    /**
     * What was said, written into documents (ADR 0009). Constructed here rather than injected: it
     * needs exactly what this service already holds, and every call site is in this file.
     */
    private readonly messages: ChatMessageProjection;

    /**
     * Hands the projection the one thing this service does not have: the server-side markdown writer
     * (ADR 0010), which is built after this service because it needs the sync hub. Until it arrives
     * no documents are written, which is the right behaviour for a half-built process rather than a
     * reason to make every caller construct one.
     */
    attachContent(content: ContentWriter): void {
        this.messages.attachContent(content);
    }

    /**
     * Writes the documents after anything that settles a message, without ever failing the operation
     * that caused it. A turn that answered is a turn that answered; the document is a second copy of
     * it in the tree, and the next append or switch tries again anyway.
     */
    private async project(containerId: string): Promise<void> {
        try {
            await this.messages.reconcile(containerId);
        } catch (error) {
            this.log.warn({ err: error, chatId: containerId }, "could not write a chat's messages");
        }
    }

    /**
     * Applies a change to the transcript and puts it on the wire.
     *
     * The one write path. `CrdtService.mutate` is what the platform uses to author a document it owns
     * — the same door `WorkflowAuthoring` and `ContentWriter` go through — and it does not pass the
     * `serverAuthored` guard in `ws/sync.ts`, which only stands between a *user connection* and this
     * document.
     */
    private async write<T>(containerId: string, mutation: (doc: LoroDoc) => T): Promise<T> {
        let result!: T;
        const applied = await this.crdt.mutate(containerId, "content", (doc) => {
            result = mutation(doc);
        });
        if (applied) {
            this.publish(containerId, applied.payload);
        }
        return result;
    }

    /** The transcript document, for the reads. */
    private async doc(containerId: string): Promise<LoroDoc> {
        return this.crdt.document(containerId, "content");
    }

    /**
     * Creates a chat container.
     *
     * A chat goes in an ordinary folder now, so where a *placeless* one goes is a preference rather
     * than a type. The rail's agent button has no place in mind — a chat started from the panel is a
     * chat, not a chat *in* something — and the private root would fill the top level of the sidebar
     * with a conversation per question within a week. The sidebar's "New… → Chat" passes the folder
     * the user right-clicked, and an explicit choice always wins over the preference.
     */
    async create(userId: string, request: CreateChatRequest): Promise<Chat> {
        const parentId = request.parentId ?? (await this.home(userId)).id;
        const container = await this.containers.create(userId, {
            type: chatContainerType,
            parentId,
            title: request.title ?? untitledChat,
            icon: null,
            config: null,
            linkTo: null
        });
        return this.ensure(userId, container.id);
    }

    /**
     * Where a chat with no place of its own goes: the user's chosen folder, or one made on first use.
     * The memory document is made here too (ADR 0050), which is why this is not private.
     *
     * The pointer is checked rather than trusted on every use. A folder can be trashed, handed to
     * somebody else, or stop being a folder, and each of those turns "the default" into an id that
     * would fail the create with something the user cannot act on. So a pointer that no longer
     * resolves is treated as absent — a fresh folder is made and the pointer moves to it — and the
     * chat the user asked for still happens.
     *
     * Before making one, the `Chats` folder already at the top of their tree is adopted. An absent
     * pointer is not proof there is no folder: a choice that never reached the server (the chat plugin
     * shipped without declaring the preference) and a pointer at a folder since trashed both leave one
     * behind, and making another beside it is the "second Chats folder" nobody can explain.
     */
    async home(userId: string): Promise<{ id: string }> {
        const settings = await this.users.settingsOf(userId);
        const chosen = settings.defaultChatFolderId;
        if (chosen) {
            const usable = await this.usable(userId, chosen);
            if (usable) {
                return { id: chosen };
            }
        }

        const root = await this.containers.ensureUserRoot(userId);
        const [existing] = await this.db
            .select({ id: containers.id })
            .from(containers)
            .where(
                and(
                    eq(containers.parentId, root.id),
                    eq(containers.type, chatHomeType),
                    eq(containers.title, chatHomeTitle),
                    isNull(containers.deletedAt)
                )
            )
            .orderBy(containers.createdAt)
            .limit(1);
        if (existing) {
            await this.users.updateSettings(userId, { defaultChatFolderId: existing.id });
            return existing;
        }

        const made = await this.containers.create(userId, {
            type: chatHomeType,
            parentId: root.id,
            title: chatHomeTitle,
            // The glyph the `chats` type used to supply. An ordinary directory would otherwise turn
            // into a plain folder the day this stopped being a type of its own.
            icon: "sparkles",
            config: null,
            linkTo: null
        });
        await this.users.updateSettings(userId, { defaultChatFolderId: made.id });
        return made;
    }

    /** Whether that id is still a folder this user may put a chat in. */
    private async usable(userId: string, containerId: string): Promise<boolean> {
        try {
            const container = await this.containers.get(userId, containerId);
            return container.type === chatHomeType && container.deletedAt === null;
        } catch {
            // Gone, or no longer readable by this user. Either way it is not the default any more.
            return false;
        }
    }

    /**
     * The chat's state.
     *
     * There is nothing to create any more: a chat container made through the ordinary container API
     * (the sidebar's "New…" menu, an import, a test) has an empty `chat@1` document from the moment
     * it exists, which is exactly what a chat with no messages is. The name is kept because every
     * caller reads as "make sure this is a chat and give me its state", which is still what it does.
     */
    async ensure(userId: string, containerId: string): Promise<Chat> {
        const container = await this.containers.get(userId, containerId);
        if (container.type !== chatContainerType) {
            throw badRequest("That container is not a chat");
        }
        const meta = readChatMeta(await this.doc(containerId));
        return this.toDto(userId, containerId, container.title, container.ownerId, meta, {
            createdAt: container.createdAt,
            updatedAt: container.updatedAt
        });
    }

    /**
     * The user's own chats, most recently used first — the panel's "recent" menu.
     *
     * Scoped to ownership rather than to permission on purpose: a chat shared with you is a container
     * in your sidebar like any other, and it does not belong in the list of conversations *you* have
     * been having.
     *
     * Ordered by the **container's** `updated_at`, which is the change this made: there is no longer a
     * `chat` row with a timestamp of its own, so a turn bumps the container (see {@link touch}) and a
     * rename bumps it too. That is a real difference — renaming a conversation moves it up the recent
     * list — and it is the uniform answer rather than a second notion of "recent" for one type.
     */
    async list(userId: string, limit = 30): Promise<ChatSummary[]> {
        const rows = await this.db
            .select({ containerId: containers.id, title: containers.title, updatedAt: containers.updatedAt })
            .from(containers)
            .where(
                and(
                    eq(containers.ownerId, userId),
                    eq(containers.type, chatContainerType),
                    isNull(containers.deletedAt)
                )
            )
            .orderBy(desc(containers.updatedAt))
            .limit(limit);
        return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
    }

    /** Every node, not just the active path: the versions are what the switcher walks. */
    async transcript(userId: string, containerId: string): Promise<ChatTranscript> {
        const chat = await this.ensure(userId, containerId);
        const { nodes } = readChatTranscript(await this.doc(containerId), containerId);
        return { chat, nodes };
    }

    async update(userId: string, containerId: string, patch: UpdateChatRequest): Promise<Chat> {
        await this.acl.require(userId, containerId, "edit");
        await this.ensure(userId, containerId);
        await this.write(containerId, (doc) => {
            writeChatMeta(doc, {
                ...(patch.model !== undefined && { model: patch.model }),
                // Who chose it is written with it, because an `auto` is that person's and nobody
                // else's (security review 2026-12-14 M13, {@link modeFor}).
                ...(patch.mode !== undefined && { mode: patch.mode, modeSetBy: patch.mode ? userId : null })
            });
        });
        await this.touch(containerId);
        return this.ensure(userId, containerId);
    }

    /**
     * The `< 1/2 >` switch. `parentId` null flips which *root* version the chat opens on, which is the
     * case for an edit of the very first prompt.
     */
    async setActive(userId: string, containerId: string, parentId: string | null, childId: string): Promise<void> {
        await this.acl.require(userId, containerId, "edit");
        await this.ensure(userId, containerId);
        const child = await this.node(containerId, childId);
        if (!child) {
            throw notFound("No such message");
        }
        if ((child.parentId ?? null) !== parentId) {
            // Pointing a parent at somebody else's child would detach a branch and orphan another.
            throw conflict("That message is not a child of that branch point");
        }
        await this.link(containerId, parentId, childId);
        // The whole conversation below the switch point is a different conversation now, so the rows
        // under it are different rows.
        await this.project(containerId);
    }

    /**
     * "New chat from here" (volz-tool's fork). Everything from the root down to `atNodeId` along
     * the active path is copied into a **new chat container** beside this one, which then goes its own
     * way; the origin is untouched and is recorded on the copy so its timeline can link back.
     *
     * Node ids are reused deliberately: they are unique per chat, and keeping them means a client that
     * already holds these messages does not have to reconcile two ids for the same text.
     */
    async fork(userId: string, containerId: string, atNodeId: string): Promise<Chat> {
        const origin = await this.ensure(userId, containerId);
        const container = await this.containers.get(userId, containerId);
        const path = await this.activePath(containerId);
        const cut = path.findIndex((node) => node.id === atNodeId);
        if (cut === -1) {
            throw badRequest("That message is not on the active path of this chat");
        }
        const inherited = path.slice(0, cut + 1);

        const created = await this.containers.create(userId, {
            type: chatContainerType,
            parentId: container.parentId,
            title: container.title,
            icon: null,
            config: null,
            linkTo: null
        });

        await this.write(created.id, (doc) => {
            writeChatMeta(doc, {
                model: origin.model,
                activeChildId: inherited[0]?.id ?? null,
                forkOfContainerId: containerId,
                forkAtNodeId: atNodeId,
                createdAt: new Date().toISOString()
            });
            inherited.forEach((node, index) => {
                writeChatNode(doc, {
                    id: node.id,
                    parentId: node.parentId,
                    // The last inherited node is a leaf again: what follows it is the fork's own future.
                    activeChildId: inherited[index + 1]?.id ?? null,
                    role: node.role,
                    content: node.content,
                    status: node.status,
                    model: node.model,
                    error: node.error,
                    context: node.context,
                    // Not the origin's documents: a fork's messages are its own, so filing one of them
                    // does not reach back into the conversation it was taken from. The projection
                    // writes fresh ones below.
                    containerId: null,
                    // Who wrote it stays who wrote it: a fork is the forker's, and the messages it
                    // inherited are still the words of whoever typed them.
                    authorId: node.authorId ?? null,
                    createdAt: node.createdAt
                });
                writeChatSteps(doc, node.id, node.steps);
            });
        });

        this.log.debug({ from: containerId, to: created.id, at: atNodeId }, "forked a chat");
        await this.project(created.id);
        return this.ensure(userId, created.id);
    }

    // --- what the turn runtime uses ----------------------------------------------------------------

    /** The conversation as it is displayed: root, then `activeChildId` all the way down. */
    async activePath(containerId: string): Promise<ChatNode[]> {
        return readChatActivePath(await this.doc(containerId), containerId);
    }

    async node(containerId: string, nodeId: string): Promise<ChatNode | undefined> {
        return readChatNode(await this.doc(containerId), containerId, nodeId);
    }

    /**
     * Stores the user's message and makes it the active continuation of its parent.
     *
     * A parent that already has children keeps them: this is what an edit or a retry does — the new
     * node becomes the active one and the previous version is a sibling the switcher can walk back to.
     */
    async appendUser(containerId: string, node: AppendUserNode): Promise<ChatNode> {
        if (await this.node(containerId, node.id)) {
            throw conflict("That message id already exists in this chat");
        }
        await this.write(containerId, (doc) => {
            writeChatNode(doc, {
                id: node.id,
                parentId: node.parentId,
                activeChildId: null,
                role: "user",
                content: node.content,
                status: "done",
                model: null,
                error: null,
                context: node.context,
                containerId: null,
                authorId: node.authorId,
                createdAt: new Date().toISOString()
            });
            this.pointAt(doc, node.parentId, node.id);
        });
        await this.touch(containerId);
        await this.nameFromFirstPrompt(containerId, node.content);
        // A prompt is a message too, and this is where it lands as a document. Re-read afterwards
        // rather than returning what was written: the projection has just put `containerId` on it, and
        // a node that reaches the browser without it is a message with no page — which is what the
        // transcript renders, and what the table import needs (ADR 0009).
        await this.project(containerId);
        return (await this.node(containerId, node.id))!;
    }

    /** Stores an answer. Called at every round of a running turn, and once more when it settles. */
    async appendAgent(containerId: string, node: AppendAgentNode): Promise<ChatNode> {
        await this.write(containerId, (doc) => {
            const existing = readChatNode(doc, containerId, node.id);
            writeChatNode(doc, {
                id: node.id,
                parentId: node.parentId,
                role: "agent",
                content: node.content,
                status: node.status,
                model: node.model,
                error: node.error,
                context: existing?.context ?? [],
                containerId: existing?.containerId ?? null,
                createdAt: existing?.createdAt ?? new Date().toISOString()
            });
            writeChatSteps(doc, node.id, node.steps);
            this.pointAt(doc, node.parentId, node.id);
        });
        await this.touch(containerId);
        // Only once the turn has settled. This is called at every round of a running turn (ADR 0009),
        // and a projection that ran on each of them would go looking for work it cannot do yet — on
        // the path a person is waiting on.
        if (node.status !== "running" && node.status !== "awaiting") {
            await this.project(containerId);
        }
        return (await this.node(containerId, node.id))!;
    }

    /**
     * Records what the conversation before a point comes to, so later turns can send it instead
     * (ADR 0050).
     *
     * The transcript is untouched: this is about what is *sent*, not about what happened. A chat that
     * is later forked or switched to another branch keeps the summary, which is correct — the path it
     * covers is the path it was made from, and `summaryThrough` names the node it reaches.
     */
    async setSummary(containerId: string, summary: string, throughNodeId: string): Promise<void> {
        await this.write(containerId, (doc) => {
            writeChatMeta(doc, { summary, summaryThroughNodeId: throughNodeId });
        });
        await this.touch(containerId);
    }

    /** Points a parent (or the chat itself) at its new active child, inside an open mutation. */
    private pointAt(doc: LoroDoc, parentId: string | null, childId: string): void {
        if (parentId === null) {
            writeChatMeta(doc, { activeChildId: childId });
            return;
        }
        linkChatNode(doc, parentId, childId);
    }

    /** The same, as its own write. */
    private async link(containerId: string, parentId: string | null, childId: string): Promise<void> {
        await this.write(containerId, (doc) => {
            this.pointAt(doc, parentId, childId);
        });
        await this.touch(containerId);
    }

    /**
     * Names the container after the first thing the user said, while it still has its placeholder
     * name — so the sidebar and the tab say something before the first token of the answer. It is
     * provisional: the model names the conversation once its first answer settles ({@link
     * firstExchange}, {@link retitle}).
     */
    private async nameFromFirstPrompt(containerId: string, prompt: string): Promise<void> {
        const [container] = await this.db
            .select({ title: containers.title, parentId: containers.parentId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!container || (container.title !== untitledChat && container.title !== "")) {
            return;
        }
        const title = firstPromptTitle(prompt);
        if (!title) {
            return;
        }
        await this.db.update(containers).set({ title, updatedAt: new Date() }).where(eq(containers.id, containerId));
        this.containers.emit({ containerId, parentId: container.parentId, change: "updated" });
    }

    /**
     * The opening prompt and the provisional name it gave the chat, when `userNodeId` is that prompt and
     * the chat is still called by it — which is what makes the first answer the moment to name it.
     *
     * Nothing otherwise: a later turn, an edit of the first message after the chat was named, a chat
     * somebody renamed, a fork (which keeps its origin's name). Nothing records that a person chose a
     * name, and nothing needs to: a name that is not the provisional one is not ours to replace.
     */
    async firstExchange(
        containerId: string,
        userNodeId: string
    ): Promise<{ prompt: string; title: string } | undefined> {
        const node = await this.node(containerId, userNodeId);
        if (!node || node.role !== "user" || node.parentId !== null) {
            return undefined;
        }
        const [container] = await this.db
            .select({ title: containers.title })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        const title = firstPromptTitle(node.content);
        return container && title !== "" && container.title === title ? { prompt: node.content, title } : undefined;
    }

    /**
     * Renames the chat from `from` to `to`, **only if it is still called `from`**.
     *
     * The name is generated while the person can see the chat, and renaming it in the meantime is an
     * ordinary thing to do; the comparison is in the `update` itself so that a rename landing between
     * the check and the write still wins.
     */
    async retitle(containerId: string, from: string, to: string): Promise<boolean> {
        const changed = await this.db
            .update(containers)
            .set({ title: to, updatedAt: new Date() })
            .where(and(eq(containers.id, containerId), eq(containers.title, from)))
            .returning({ parentId: containers.parentId });
        const [row] = changed;
        if (!row) {
            return false;
        }
        this.containers.emit({ containerId, parentId: row.parentId, change: "updated" });
        return true;
    }

    /**
     * Marks the conversation as having just been used.
     *
     * The container's own column, because the chat's is gone. Deliberately not routed through
     * `ContainerService`: this is not a change to the container — nothing about its title, place or
     * permissions moved — and announcing one on every round of a turn would put a tree event on every
     * socket forty times an answer.
     */
    private async touch(containerId: string): Promise<void> {
        await this.db.update(containers).set({ updatedAt: new Date() }).where(eq(containers.id, containerId));
    }

    private async toDto(
        viewerId: string,
        containerId: string,
        title: string,
        ownerId: string,
        meta: ChatMeta,
        stamps: { createdAt: string; updatedAt: string }
    ): Promise<Chat> {
        return {
            containerId,
            title,
            model: meta.model,
            mode: meta.mode,
            effectiveMode: await this.modeFor(viewerId, ownerId, meta),
            activeChildId: meta.activeChildId,
            forkOf: await this.forkOrigin(meta),
            summary: meta.summary,
            summaryThrough: meta.summaryThroughNodeId,
            createdAt: meta.createdAt ?? stamps.createdAt,
            updatedAt: stamps.updatedAt
        };
    }

    /**
     * The mode a turn of `userId` runs in, in this chat (ADR 0035; per person since the security review
     * of 2026-12-14, M13).
     *
     * A shared chat is a place several people prompt, and each turn runs as the person who sent it. An
     * `auto` was one switch for all of them, settable by anybody with `edit` — so one person could put
     * another's turns into auto mode, then write the instruction those turns would follow. The rule
     * now, and the conservative one:
     *
     *  - **`ask` declared** is `ask` for everybody.
     *  - **`auto` declared** is `auto` only for the person who chose it. A chat whose mode was set
     *    before the setter was recorded counts as set by its owner, which is who set it in nearly every
     *    chat there is.
     *  - **Nothing declared** follows the owner's `defaultAgentMode` for the owner, and is `ask` for
     *    anybody else: a default is about one's own conversations, not about somebody else's.
     *
     * Resolved rather than copied at creation, as before: somebody who decides they want auto mode
     * from now on means the conversations they have not made a decision about.
     */
    async modeFor(userId: string, ownerId: string, meta: Pick<ChatMeta, "mode" | "modeSetBy">): Promise<AgentMode> {
        if (meta.mode === "ask") {
            return "ask";
        }
        if (meta.mode === "auto") {
            return (meta.modeSetBy ?? ownerId) === userId ? "auto" : "ask";
        }
        if (userId !== ownerId) {
            return "ask";
        }
        const [user] = await this.db
            .select({ settings: users.settings })
            .from(users)
            .where(eq(users.id, ownerId))
            .limit(1);
        return user?.settings?.defaultAgentMode ?? "ask";
    }

    /** The mode a turn of `userId` runs in, by chat id, for a caller holding no container — the turn runtime. */
    async mode(containerId: string, userId: string): Promise<AgentMode> {
        const [container] = await this.db
            .select({ ownerId: containers.ownerId })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!container) {
            return "ask";
        }
        return this.modeFor(userId, container.ownerId, readChatMeta(await this.doc(containerId)));
    }

    /**
     * The origin of a fork, with its *current* title — the divider in the timeline is a link, and a
     * link labelled with a name from three renames ago is a link to somewhere the reader does not
     * recognise. A deleted origin degrades to no divider at all rather than to a dead link.
     */
    private async forkOrigin(meta: ChatMeta): Promise<Chat["forkOf"]> {
        if (!meta.forkOfContainerId || !meta.forkAtNodeId) {
            return null;
        }
        const [origin] = await this.db
            .select({ title: containers.title, deletedAt: containers.deletedAt })
            .from(containers)
            .where(eq(containers.id, meta.forkOfContainerId))
            .limit(1);
        if (!origin || origin.deletedAt) {
            return null;
        }
        return { containerId: meta.forkOfContainerId, title: origin.title, at: meta.forkAtNodeId };
    }
}
