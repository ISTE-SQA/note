import { createHash } from "node:crypto";
import { betweenMany, readChatActivePath, readChatTranscript, writeChatNode } from "@note/container-model";
import { findMarkdownTables, toAst, toPlainText } from "@note/editor-model";
import { and, eq, isNull } from "drizzle-orm";
import type { ContentWriter } from "../containers/content.js";
import type { ContainerService } from "../containers/service.js";
import type { CrdtService } from "../crdt/service.js";
import type { Database } from "../db/index.js";
import { containers } from "../db/schema.js";
import type { Logger } from "../logger.js";

/**
 * Every message of a chat, written into a **document** (ADR 0051).
 *
 * A conversation has been a container since ADR 0009 and its messages have been rows in SQL, which
 * left them as the one thing in the product that could not be pointed at: no row in the tree, no id
 * to link to, no drag onto the page they were written for. Getting an answer out of a chat meant
 * selecting the text.
 *
 * So each settled message — the question as much as the answer — is written into an ordinary
 * `document` container under its chat, and from that moment it is a document like any other: it can be
 * opened, linked, embedded in a page, dragged into a folder, searched, exported and annotated. Nothing
 * here is a special case in the shell, and that is the point of doing it this way rather than with a
 * type of the chat's own.
 *
 * ## The row is the transcript; the document is the artefact
 *
 * The `chat@1` document stays the authority for what was said, because that is what the conversation
 * is read from, what a version switch walks and what a fork copies (ADR 0009). The document is written once,
 * when the message settles, and then belongs to whoever is looking at it — the same one-way shape a
 * mirrored mail or chat message already has (§3.2). Editing the document does not rewrite history, and
 * history does not overwrite the edit.
 *
 * ## Create once, and never take one away
 *
 * The projection writes a document the first time a message settles and records its id on the row. It
 * never rewrites one, never moves one, and never deletes one — not when a prompt is edited into a new
 * version, not when the conversation switches branches. Two reasons, and the second is the one that
 * decides it: a document that has been dragged into a folder, embedded in a page or annotated is
 * somebody's work by then, and no projection should be able to delete somebody's work because they
 * pressed "ask again". The cost is that a retried turn leaves the documents of the version it replaced
 * under the chat; they are real answers that were really given, and they can be deleted by hand.
 *
 * A row whose `containerId` names a document that has since been deleted stays as it is. The dangling
 * id is the record that there was one, and it is what stops a second being written.
 */

/** The type a message is written into: the ordinary one, deliberately. */
const documentType = "document";

/** How much of a message becomes its document's title. */
const titleChars = 80;

const untitledMessage = "Message";

/** A question, and an answer — told apart at a glance in the tree, and by nothing else. */
const promptIcon = "message-square";
const answerIcon = "sparkles";

interface ChatRow {
    rootId: string;
    ownerId: string;
}

interface Pending {
    nodeId: string;
    role: "user" | "agent";
    content: string;
    title: string;
}

export class ChatMessageProjection {
    /**
     * How markdown is written server-side (ADR 0010): the CRDT plus the publish to open sockets, in
     * one place. Attached rather than injected because it is built after the chat service — it needs
     * the sync hub — which is the same reason `ContainerService` takes its tree service that way.
     */
    private content: ContentWriter | undefined;

    constructor(
        private readonly db: Database,
        private readonly containers: ContainerService,
        private readonly crdt: CrdtService,
        private readonly log: Logger
    ) {}

    attachContent(content: ContentWriter): void {
        this.content = content;
    }

    /**
     * Writes the documents for whatever the conversation has settled and has not written yet. Safe to
     * run again at any time; run after everything that can settle a message or move the active
     * pointers.
     */
    async reconcile(chatContainerId: string): Promise<void> {
        if (!this.content) {
            // A server with no content writer attached cannot write markdown at all. That is only ever
            // a partially-built process (a unit test, a CLI), and writing an empty document would be
            // worse than writing none.
            return;
        }
        const chat = await this.chatRow(chatContainerId);
        if (!chat) {
            return;
        }
        const pending = await this.pending(chatContainerId);
        if (pending.length === 0) {
            return;
        }

        // Appended after whatever is already under the chat, in the order they were said. Keys are
        // handed out once, at creation, and never rewritten: a document somebody has since dragged
        // elsewhere in the level is theirs to have moved.
        const last = await this.lastKey(chatContainerId);
        const keys = betweenMany(last, null, pending.length);

        for (const [index, message] of pending.entries()) {
            try {
                await this.write(chatContainerId, chat, message, keys[index]!);
            } catch (error) {
                // One message failing must not stop the rest, and must never fail the turn that
                // produced it: the answer is given either way, and the next settle tries again.
                this.log.warn(
                    { err: error, chatId: chatContainerId, nodeId: message.nodeId },
                    "could not write a message's document"
                );
            }
        }
    }

    /**
     * The document a message is written into, derived from the chat and the node rather than fresh.
     *
     * This is what makes the write safe for two servers reconciling one chat at once. It used to be a
     * `uuidv7` plus a compare-and-set on `chat_message.container_id is null` — a claim a row can hold
     * and a Loro map key cannot, because a map write is last-write-wins and both servers would win in
     * turn, leaving one orphan document under the conversation.
     *
     * A derived id moves the race to where it can still be settled atomically: both servers compute
     * the *same* id, both insert it, and the primary key refuses the second. The node's `containerId`
     * goes back to being what it always read as — a record that the document exists — rather than the
     * lock.
     *
     * Both halves are in the hash because a **fork reuses node ids** (ADR 0009): the same nodeId in
     * two chats is two different messages and two different documents.
     */
    private documentIdFor(chatContainerId: string, nodeId: string): string {
        const digest = createHash("sha256").update(`chat-message:${chatContainerId}:${nodeId}`).digest();
        const bytes = Buffer.from(digest.subarray(0, 16));
        // Version 8 (custom) and the RFC 4122 variant, so what lands in a `uuid` column is a real UUID
        // rather than sixteen bytes that happen to be printed like one.
        bytes[6] = (bytes[6]! & 0x0f) | 0x80;
        bytes[8] = (bytes[8]! & 0x3f) | 0x80;
        const hex = bytes.toString("hex");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }

    private async write(chatContainerId: string, chat: ChatRow, message: Pending, sortKey: string): Promise<void> {
        const id = this.documentIdFor(chatContainerId, message.nodeId);
        // The insert is the claim. A second server that got here first owns the document and this one
        // stops — including when the document was written and has since been deleted, which is the
        // behaviour the dangling id used to give: a message gets one document, once, ever.
        const inserted = await this.db
            .insert(containers)
            .values({
                id,
                type: documentType,
                pluginId: "note.core",
                parentId: chatContainerId,
                rootId: chat.rootId,
                sortKey,
                title: message.title,
                icon: message.role === "user" ? promptIcon : answerIcon,
                // The chat's owner: a conversation shared with somebody shares what was said in it, and
                // the document inherits that ACL by sitting inside it.
                ownerId: chat.ownerId
            })
            .onConflictDoNothing()
            .returning({ id: containers.id });
        if (inserted.length === 0) {
            // Somebody else wrote it. Record it on the node anyway if that has not happened yet, so
            // the transcript can still link to the page.
            await this.claim(chatContainerId, message.nodeId, id);
            return;
        }

        await this.content!.apply(id, message.content, "replace");
        await this.claim(chatContainerId, message.nodeId, id);
        this.containers.emit({ containerId: id, parentId: chatContainerId, change: "created" });
        this.log.debug({ chatId: chatContainerId, nodeId: message.nodeId, containerId: id }, "wrote a message");
    }

    /** Records the document on the node, which is what the transcript renders from (ADR 0051). */
    private async claim(chatContainerId: string, nodeId: string, containerId: string): Promise<void> {
        const applied = await this.crdt.mutate(chatContainerId, "content", (doc) => {
            const node = readChatTranscript(doc, chatContainerId).nodes.find((entry) => entry.id === nodeId);
            if (!node || node.containerId === containerId) {
                return;
            }
            writeChatNode(doc, { ...node, containerId });
        });
        if (applied) {
            this.publish?.(chatContainerId, applied.payload);
        }
    }

    /** Set by the chat service, so a window watching the conversation sees the page appear. */
    publish: ((containerId: string, payload: Uint8Array) => void) | undefined;

    private async chatRow(chatContainerId: string): Promise<ChatRow | undefined> {
        const [row] = await this.db
            .select({ rootId: containers.rootId, ownerId: containers.ownerId })
            .from(containers)
            .where(and(eq(containers.id, chatContainerId), isNull(containers.deletedAt)))
            .limit(1);
        return row;
    }

    /**
     * The key to append after: whatever sits last under the chat right now.
     *
     * Ordered ascending and read from the end rather than ordered descending, so that this asks the
     * database exactly the question every other reader of a level asks — a sort key is a fractional
     * string and the two orders are not mirror images of each other under every collation.
     */
    private async lastKey(chatContainerId: string): Promise<string | null> {
        const rows = await this.db
            .select({ sortKey: containers.sortKey })
            .from(containers)
            .where(and(eq(containers.parentId, chatContainerId), isNull(containers.deletedAt)))
            .orderBy(containers.sortKey);
        return rows.at(-1)?.sortKey ?? null;
    }

    /**
     * The settled messages of the active conversation that have no document yet, oldest first.
     *
     * A turn that is still running is skipped: the node is written when it starts and updated at every
     * round (ADR 0049), so writing then would file the model's first sentence and leave it there. An
     * `error` or `aborted` turn does get its document if it said anything — what an answer got as far
     * as saying is still what happened.
     */
    private async pending(chatContainerId: string): Promise<Pending[]> {
        const doc = await this.crdt.document(chatContainerId, "content");
        const pending: Pending[] = [];
        // `readChatActivePath` already walks the pointers with the cycle bound this needed a
        // hand-written loop for while it was reading rows.
        for (const node of readChatActivePath(doc, chatContainerId)) {
            if (node.containerId || !settled(node.status) || node.content.trim() === "") {
                continue;
            }
            pending.push({
                nodeId: node.id,
                role: node.role === "user" ? "user" : "agent",
                content: node.content,
                title: titleOf(node.content)
            });
        }
        return pending;
    }
}

function settled(status: string): boolean {
    return status !== "running" && status !== "awaiting";
}

/**
 * What the document is called: **what is inside it**, like every other document.
 *
 * An answer prefers a heading it gave itself — a reply opening with `## Deployment checklist` has
 * named itself and no summary of ours beats it — and otherwise takes its first line.
 *
 * Naming an answer after the *question* was tried first and is wrong here, however well it reads in
 * isolation: the question is a document too, sitting directly above it with exactly that title, so
 * the tree showed every turn as the same sentence twice. A row is labelled by its own contents; the
 * question is one row up.
 */
function titleOf(content: string): string {
    return clamp(headingOf(content) || firstLine(withoutTables(content)) || columnsOf(content) || untitledMessage);
}

/**
 * The message with its markdown tables cut out.
 *
 * A table is an *import format* here (ADR 0001): the browser turns one into a table container as soon
 * as the message lands, so a document named `| Name | Diameter |` is named after syntax that no longer
 * exists in it. What the page is about is the prose around the table — and where there is none, the
 * columns are the closest thing to a name the message contains.
 */
function withoutTables(content: string): string {
    let out = "";
    let at = 0;
    for (const table of findMarkdownTables(content)) {
        out += content.slice(at, table.from);
        at = table.to;
    }
    return out + content.slice(at);
}

/** "Name, Diameter" — for a message that is nothing but a table. */
function columnsOf(content: string): string {
    const [table] = findMarkdownTables(content);
    const columns = table?.header.map((cell) => cell.trim()).filter(Boolean) ?? [];
    return columns.join(", ");
}

/**
 * The first heading, and only a heading.
 *
 * `deriveTitle` looks like the right tool and is not: it falls back to the first paragraph, which for
 * an answer is "Sure! Here is what I found" — and having taken that it would never reach the question,
 * which is the better name in exactly the cases where a heading is missing.
 */
function headingOf(markdown: string): string {
    for (const block of toAst(markdown).blocks) {
        if (block.kind === "heading") {
            const text = toPlainText(markdown.slice(block.from, block.to)).trim();
            if (text !== "") {
                return text;
            }
        }
    }
    return "";
}

function firstLine(markdown: string): string {
    for (const line of toPlainText(markdown).split("\n")) {
        if (line.trim() !== "") {
            return line.trim();
        }
    }
    return "";
}

function clamp(title: string): string {
    return title.length > titleChars ? `${title.slice(0, titleChars).trimEnd()}…` : title;
}
