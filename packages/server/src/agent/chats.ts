import {
    chatNodeSchema,
    chatStepSchema,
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
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { AuthService } from "../auth/service.js";
import type { AclService } from "../containers/acl.js";
import type { ContainerService } from "../containers/service.js";
import type { Database } from "../db/index.js";
import { chatMessages, chats, containers, users, type ChatMessageRow } from "../db/schema.js";
import { badRequest, conflict, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { ContentWriter } from "../containers/content.js";
import { ChatMessageProjection } from "./message-projection.js";

/**
 * The chat transcript: a **tree of messages** hanging off a chat container (Note.md §8.1, ADR 0009).
 *
 * The tree is the whole design. A linear list would make an edited prompt either destroy the answer
 * it produced or duplicate the conversation; a tree makes it a *sibling*, and the `< 1/2 >` switcher
 * everybody knows from ChatGPT is then a pointer flip rather than a rewrite. Three operations fall
 * out of that shape and nothing else is needed:
 *
 *  - **send** — insert a node under a parent, and make it that parent's active child;
 *  - **switch** — bend one `active_child_id` pointer to a sibling;
 *  - **fork** — copy the active path down to a node into a *new* chat container, and carry on there.
 *
 * The active conversation is what you get by following `active_child_id` from the chat's root. Every
 * node is kept, so nothing a person said is ever thrown away by an edit.
 */

/** The container type a chat is. Core, not a plugin — §8 makes the agent a platform feature. */
export const chatContainerType = "chat";

/** What the folder made on first use is called. It is an ordinary directory; only the name is ours. */
const chatHomeTitle = "Chats";
const chatHomeType = "directory";

/** What a chat is called before its first prompt names it. */
const untitledChat = "New chat";

/** How much of the first prompt becomes the container's title. */
const titleChars = 60;

export interface AppendUserNode {
    id: string;
    parentId: string | null;
    content: string;
    context: string[];
}

export interface AppendAgentNode {
    id: string;
    parentId: string;
    content: string;
    steps: ChatStep[];
    /**
     * `running` and `awaiting` are what an unfinished turn is stored as (ADR 0049): the node is
     * written when the turn starts and updated at every round, so a reload mid-answer shows what
     * there is so far rather than a prompt with nothing under it.
     */
    status: ChatNodeStatus;
    model: string | null;
    error: string | null;
}

export class ChatService {
    constructor(
        private readonly db: Database,
        private readonly acl: AclService,
        private readonly containers: ContainerService,
        // For `defaultChatFolderId`: where a chat with no place of its own goes is a per-user
        // preference now, not a container type.
        private readonly users: AuthService,
        private readonly log: Logger
    ) {
        this.messages = new ChatMessageProjection(db, containers, log);
    }

    /**
     * What was said, written into documents (ADR 0051). Constructed here rather than injected: it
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
     * Creates a chat container and its state row.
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
        const [row] = await this.db.insert(chats).values({ containerId: container.id }).returning();
        return this.toDto(row!, container.title);
    }

    /**
     * Where a chat with no place of its own goes: the user's chosen folder, or one made on first use.
     *
     * The pointer is checked rather than trusted on every use. A folder can be trashed, handed to
     * somebody else, or stop being a folder, and each of those turns "the default" into an id that
     * would fail the create with something the user cannot act on. So a pointer that no longer
     * resolves is treated as absent — a fresh folder is made and the pointer moves to it — and the
     * chat the user asked for still happens.
     */
    private async home(userId: string): Promise<{ id: string }> {
        const settings = await this.users.settingsOf(userId);
        const chosen = settings.defaultChatFolderId;
        if (chosen) {
            const usable = await this.usable(userId, chosen);
            if (usable) {
                return { id: chosen };
            }
        }

        const root = await this.containers.ensureUserRoot(userId);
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
     * The chat's state, creating the row if the container was made through the ordinary container API
     * (the sidebar's "New…" menu, an import, a test). A chat container without a chat row is a chat
     * with no messages, not an error — the row carries state, not existence.
     */
    async ensure(userId: string, containerId: string): Promise<Chat> {
        const container = await this.containers.get(userId, containerId);
        if (container.type !== chatContainerType) {
            throw badRequest("That container is not a chat");
        }
        const [existing] = await this.db.select().from(chats).where(eq(chats.containerId, containerId)).limit(1);
        if (existing) {
            return this.toDto(existing, container.title);
        }
        const [created] = await this.db
            .insert(chats)
            .values({ containerId })
            // Two windows opening the same fresh chat at once is a race the database can settle.
            .onConflictDoNothing()
            .returning();
        if (created) {
            return this.toDto(created, container.title);
        }
        const [row] = await this.db.select().from(chats).where(eq(chats.containerId, containerId)).limit(1);
        return this.toDto(row!, container.title);
    }

    /**
     * The user's own chats, most recently used first — the panel's "recent" menu.
     *
     * Scoped to ownership rather than to permission on purpose: a chat shared with you is a container
     * in your sidebar like any other, and it does not belong in the list of conversations *you* have
     * been having. Ordered by the chat's own `updated_at`, which a turn bumps and a rename does not.
     */
    async list(userId: string, limit = 30): Promise<ChatSummary[]> {
        const rows = await this.db
            .select({ containerId: chats.containerId, title: containers.title, updatedAt: chats.updatedAt })
            .from(chats)
            .innerJoin(containers, eq(containers.id, chats.containerId))
            .where(and(eq(containers.ownerId, userId), isNull(containers.deletedAt)))
            .orderBy(desc(chats.updatedAt))
            .limit(limit);
        return rows.map((row) => ({ ...row, updatedAt: row.updatedAt.toISOString() }));
    }

    /** Every node, not just the active path: the versions are what the switcher walks. */
    async transcript(userId: string, containerId: string): Promise<ChatTranscript> {
        const chat = await this.ensure(userId, containerId);
        const rows = await this.db
            .select()
            .from(chatMessages)
            .where(eq(chatMessages.chatId, containerId))
            .orderBy(asc(chatMessages.createdAt));
        return { chat, nodes: rows.map(toNode) };
    }

    async update(userId: string, containerId: string, patch: UpdateChatRequest): Promise<Chat> {
        await this.acl.require(userId, containerId, "edit");
        const chat = await this.ensure(userId, containerId);
        const [row] = await this.db
            .update(chats)
            .set({
                ...(patch.model !== undefined && { model: patch.model }),
                ...(patch.mode !== undefined && { mode: patch.mode }),
                updatedAt: new Date()
            })
            .where(eq(chats.containerId, containerId))
            .returning();
        return this.toDto(row!, chat.title);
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
        if (parentId === null) {
            await this.db
                .update(chats)
                .set({ activeChildId: childId, updatedAt: new Date() })
                .where(eq(chats.containerId, containerId));
            await this.project(containerId);
            return;
        }
        await this.db
            .update(chatMessages)
            .set({ activeChildId: childId })
            .where(and(eq(chatMessages.chatId, containerId), eq(chatMessages.id, parentId)));
        await this.touch(containerId);
        // The whole conversation below the switch point is a different conversation now, so the rows
        // under it are different rows.
        await this.project(containerId);
    }

    /**
     * "New chat from here" (§8.1, volz-tool's fork). Everything from the root down to `atNodeId` along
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
        const [row] = await this.db
            .insert(chats)
            .values({
                containerId: created.id,
                model: origin.model,
                activeChildId: inherited[0]?.id ?? null,
                forkOfContainerId: containerId,
                forkAtNodeId: atNodeId
            })
            .returning();

        if (inherited.length > 0) {
            await this.db.insert(chatMessages).values(
                inherited.map((node, index) => ({
                    id: node.id,
                    chatId: created.id,
                    parentId: node.parentId,
                    // The last inherited node is a leaf again: what follows it is the fork's own future.
                    activeChildId: inherited[index + 1]?.id ?? null,
                    role: node.role,
                    content: node.content,
                    steps: node.steps as unknown[],
                    status: node.status,
                    model: node.model,
                    error: node.error,
                    context: node.context
                }))
            );
        }
        this.log.debug({ from: containerId, to: created.id, at: atNodeId }, "forked a chat");
        // The copy carries the messages it inherited, and they are copies: a fork's documents are its
        // own, so filing one of them does not reach back into the conversation it was taken from.
        await this.project(created.id);
        return this.toDto(row!, created.title);
    }

    // --- what the turn runtime uses ----------------------------------------------------------------

    /** The conversation as it is displayed: root, then `active_child_id` all the way down. */
    async activePath(containerId: string): Promise<ChatNode[]> {
        const rows = await this.db.select().from(chatMessages).where(eq(chatMessages.chatId, containerId));
        const byId = new Map(rows.map((row) => [row.id, row]));
        const [chat] = await this.db.select().from(chats).where(eq(chats.containerId, containerId)).limit(1);

        const path: ChatNode[] = [];
        let current = chat?.activeChildId ? byId.get(chat.activeChildId) : undefined;
        // Bounded by the node count: a cycle in the pointers would otherwise be an infinite loop, and
        // the pointers are written by three different operations.
        for (let depth = 0; current && depth <= rows.length; depth += 1) {
            path.push(toNode(current));
            current = current.activeChildId ? byId.get(current.activeChildId) : undefined;
        }
        return path;
    }

    async node(containerId: string, nodeId: string): Promise<ChatNode | undefined> {
        const [row] = await this.db
            .select()
            .from(chatMessages)
            .where(and(eq(chatMessages.chatId, containerId), eq(chatMessages.id, nodeId)))
            .limit(1);
        return row ? toNode(row) : undefined;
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
        const [row] = await this.db
            .insert(chatMessages)
            .values({
                id: node.id,
                chatId: containerId,
                parentId: node.parentId,
                role: "user",
                content: node.content,
                context: node.context
            })
            .returning();
        await this.link(containerId, node.parentId, node.id);
        await this.nameFromFirstPrompt(containerId, node.content);
        // A prompt is a message too, and this is where it lands as a document. Re-read afterwards
        // rather than returning the inserted row: the projection has just written `container_id` onto
        // it, and a node that reaches the browser without it is a message with no page — which is what
        // the transcript renders, and what the table import needs (ADR 0051).
        await this.project(containerId);
        return (await this.node(containerId, node.id)) ?? toNode(row!);
    }

    /** Stores a settled answer. Called once per turn, when the stream is over. */
    async appendAgent(containerId: string, node: AppendAgentNode): Promise<ChatNode> {
        const [row] = await this.db
            .insert(chatMessages)
            .values({
                id: node.id,
                chatId: containerId,
                parentId: node.parentId,
                role: "agent",
                content: node.content,
                steps: node.steps as unknown[],
                status: node.status,
                model: node.model,
                error: node.error
            })
            .onConflictDoUpdate({
                target: [chatMessages.chatId, chatMessages.id],
                set: {
                    content: node.content,
                    steps: node.steps as unknown[],
                    status: node.status,
                    model: node.model,
                    error: node.error
                }
            })
            .returning();
        await this.link(containerId, node.parentId, node.id);
        // Only once the turn has settled. This is called at every round of a running turn (ADR 0049),
        // and a projection that ran on each of them would go looking for work it cannot do yet — on
        // the path a person is waiting on.
        if (node.status !== "running" && node.status !== "awaiting") {
            await this.project(containerId);
            // As in `appendUser`: a settled node has to carry the document the projection just wrote.
            return (await this.node(containerId, node.id)) ?? toNode(row!);
        }
        return toNode(row!);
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
        await this.db
            .update(chats)
            .set({ summary, summaryThroughNodeId: throughNodeId, updatedAt: new Date() })
            .where(eq(chats.containerId, containerId));
    }

    /** Points a parent (or the chat itself) at its new active child. */
    private async link(containerId: string, parentId: string | null, childId: string): Promise<void> {
        if (parentId === null) {
            await this.db
                .update(chats)
                .set({ activeChildId: childId, updatedAt: new Date() })
                .where(eq(chats.containerId, containerId));
            return;
        }
        await this.db
            .update(chatMessages)
            .set({ activeChildId: childId })
            .where(and(eq(chatMessages.chatId, containerId), eq(chatMessages.id, parentId)));
        await this.touch(containerId);
    }

    /**
     * Names the container after the first thing the user said, while it still has its placeholder
     * name. Deliberately a truncation rather than a model-written summary: a title should not cost a
     * generation, and this one is already there before the first token of the answer.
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
        // The prompt is markdown now (§8.1): it is written in the document editor, so it can carry a
        // reference to a container, and `!embed[019ff8e2-…]{mode=link}` is a uuid nobody wants as the
        // name of their conversation. `toPlainText` is the projection that already answers "what does
        // this say" — it drops an embed entirely, because the container it names is titled elsewhere.
        const line = toPlainText(prompt).trim().split("\n")[0] ?? "";
        const title = line.length > titleChars ? `${line.slice(0, titleChars).trimEnd()}…` : line;
        if (!title) {
            return;
        }
        await this.db.update(containers).set({ title, updatedAt: new Date() }).where(eq(containers.id, containerId));
        this.containers.emit({ containerId, parentId: container.parentId, change: "updated" });
    }

    private async touch(containerId: string): Promise<void> {
        await this.db.update(chats).set({ updatedAt: new Date() }).where(eq(chats.containerId, containerId));
    }

    private async toDto(row: typeof chats.$inferSelect, title: string): Promise<Chat> {
        return {
            containerId: row.containerId,
            title,
            model: row.model,
            mode: row.mode,
            effectiveMode: await this.modeOf(row),
            activeChildId: row.activeChildId,
            forkOf: await this.forkOrigin(row),
            summary: row.summary,
            summaryThrough: row.summaryThroughNodeId,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString()
        };
    }

    /**
     * What this chat's mode actually is (ADR 0035).
     *
     * The chat's own answer, or the owner's default, or `ask`. Resolved rather than copied at
     * creation on purpose: somebody who decides they want auto mode from now on means the
     * conversations they have not made a decision about, and a copy taken at creation would make that
     * setting apply to nothing they already have open.
     *
     * The **owner's** default and not the reader's: a shared chat has one mode, and which it is
     * cannot depend on who happens to have it open.
     */
    async modeOf(row: typeof chats.$inferSelect): Promise<AgentMode> {
        if (row.mode) {
            return row.mode;
        }
        const [container] = await this.db
            .select({ ownerId: containers.ownerId })
            .from(containers)
            .where(eq(containers.id, row.containerId))
            .limit(1);
        if (!container) {
            return "ask";
        }
        const [user] = await this.db
            .select({ settings: users.settings })
            .from(users)
            .where(eq(users.id, container.ownerId))
            .limit(1);
        return user?.settings?.defaultAgentMode ?? "ask";
    }

    /** The mode of a chat by id, for a caller holding no row — the turn runtime. */
    async mode(containerId: string): Promise<AgentMode> {
        const [row] = await this.db.select().from(chats).where(eq(chats.containerId, containerId)).limit(1);
        return row ? this.modeOf(row) : "ask";
    }

    /**
     * The origin of a fork, with its *current* title — the divider in the timeline is a link, and a
     * link labelled with a name from three renames ago is a link to somewhere the reader does not
     * recognise. A deleted origin degrades to no divider at all rather than to a dead link.
     */
    private async forkOrigin(row: typeof chats.$inferSelect): Promise<Chat["forkOf"]> {
        if (!row.forkOfContainerId || !row.forkAtNodeId) {
            return null;
        }
        const [origin] = await this.db
            .select({ title: containers.title, deletedAt: containers.deletedAt })
            .from(containers)
            .where(eq(containers.id, row.forkOfContainerId))
            .limit(1);
        if (!origin || origin.deletedAt) {
            return null;
        }
        return { containerId: row.forkOfContainerId, title: origin.title, at: row.forkAtNodeId };
    }
}

function toNode(row: ChatMessageRow): ChatNode {
    // Parsed rather than cast: `steps` is JSON the platform wrote, but it was written by an older
    // build the moment this file changes, and a step shape that no longer validates should degrade to
    // "no steps" rather than break a whole transcript.
    return chatNodeSchema.parse({
        id: row.id,
        chatId: row.chatId,
        parentId: row.parentId,
        activeChildId: row.activeChildId,
        role: row.role,
        content: row.content,
        steps: safeSteps(row.steps),
        status: row.status,
        model: row.model,
        error: row.error,
        context: row.context,
        containerId: row.containerId,
        createdAt: row.createdAt.toISOString()
    });
}

function safeSteps(value: unknown): unknown[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((step) => chatStepSchema.safeParse(step).success);
}
