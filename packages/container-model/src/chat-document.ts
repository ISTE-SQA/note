// Types only, exactly as `workflow-document.ts` says: this package holds no runtime Loro, both
// callers hand in a real `LoroDoc`, and that is what lets the browser's WASM build and Node's native
// build share one implementation of the layout.
import type { LoroDoc, LoroMap } from "loro-crdt";
import {
    chatNodeSchema,
    chatStepSchema,
    type AgentMode,
    type ChatNode,
    type ChatNodeStatus,
    type ChatRole,
    type ChatStep
} from "@note/protocol";

/**
 * The `chat@1` CRDT layout (Note.md §3.2, §8.1, ADR 0009, ADR 0051).
 *
 * ### Why this exists
 *
 * A chat's transcript was the one deliberate exception to D2 — `chat` and `chat_message` rows rather
 * than a Loro document — and ADR 0009 gave two reasons that were both true when it was written:
 * streaming would have been a write per token, and the shapes the transcript needs (a node tree with
 * an active-child pointer per level) would have been modelled inside a CRDT with no opinion about
 * them. Neither survived. ADR 0049 moved the write cadence to the **round boundary**, so a turn
 * already writes at exactly the rate this document does; and `workflow@1` has since demonstrated the
 * layout for a server-authored pointer graph, which is what a transcript is.
 *
 * ### The layout
 *
 * ```
 * nodes : LoroMap<nodeId, { parentId, activeChildId, role, content, status, model, error, context, containerId, createdAt }>
 * steps : LoroMap<`${nodeId}.${index}`, ChatStep>
 * meta  : LoroMap        { activeChildId, model, mode, forkOfContainerId, forkAtNodeId, summary, summaryThroughNodeId, createdAt }
 * ```
 *
 * Maps keyed by id, plain values, reading is total — the three properties `workflow@1` already has,
 * for the same reasons. What is different here, and is the reason `steps` is a map of its own rather
 * than a field of the node, is **write cost**.
 *
 * ### Why `steps` is not an array on the node
 *
 * A `LoroMap` key is a last-write-wins register: the op carries the **whole new value**, because a
 * plain value is opaque to Loro and it cannot know the new array shares its first twenty entries with
 * the old one. The log is append-only. So a step array rewritten once per round costs
 * `Σ(k=1..n) k·stepSize` — quadratic — while one key per step costs `n·stepSize`.
 *
 * Measured, 24 rounds of 2 KB steps: **602 KB against 51 KB**, and at 48 rounds 2355 KB against
 * 102 KB. The turn loop's own bound is `maxRounds = 24`, and a `thinking` step may carry 200 000
 * characters, so this is not a tail case. The cost lands in three places — the rows written, the
 * bytes broadcast to every open window on the path a person is waiting on, and the snapshot, which
 * `crdt/service.ts` writes with full history and therefore keeps — deliberately, and permanently
 * (ADR 0111).
 *
 * `content` is deliberately *not* given the same treatment: `runtime.ts` only ever assigns
 * `state.answer` in its terminal branches, so a node's content is written empty at each round and
 * once with the answer at the end. It does not accumulate, so it does not amplify.
 *
 * See the rule in CLAUDE.md §3 — *a growing value must never be the unit of a repeated write*.
 *
 * ### Reading is total
 *
 * {@link readChatTranscript} never throws and never refuses. A node written by a newer build, a step
 * shape this build no longer validates, a `meta` half-written — all of it comes back with the
 * unreadable parts dropped, because the alternative is a conversation that will not open.
 */

export const chatSchemaName = "chat@1";

const nodesKey = "nodes";
const stepsKey = "steps";
const metaKey = "meta";

type AnyMap = LoroMap<Record<string, unknown>>;

const nodesOf = (doc: LoroDoc): AnyMap => doc.getMap(nodesKey) as AnyMap;
const stepsOf = (doc: LoroDoc): AnyMap => doc.getMap(stepsKey) as AnyMap;
const metaOf = (doc: LoroDoc): AnyMap => doc.getMap(metaKey) as AnyMap;

/**
 * A step's key. The index is its position in the node's rail, which is what the transcript draws.
 *
 * Position rather than a step id because two of the three step kinds have none — only `tool` carries
 * a `callId` — and because the rail's order is itself state: `runtime.ts` moves a parked call to the
 * end when it resolves, so "where it is" is part of what happened. {@link writeChatSteps} rewrites only
 * the positions whose content actually changed, so an append costs one key.
 */
const stepKey = (nodeId: string, index: number): string => `${nodeId}.${index}`;

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function str(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function strOrNull(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function ids(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** What the document holds for one node, before the protocol's schema has looked at it. */
export interface ChatNodeInput {
    id: string;
    parentId: string | null;
    activeChildId?: string | null;
    role: ChatRole;
    content: string;
    status: ChatNodeStatus;
    model: string | null;
    error: string | null;
    context: string[];
    containerId: string | null;
    createdAt: string;
}

/** The chat's own state — everything the `chat` row used to carry apart from its timestamps. */
export interface ChatMeta {
    activeChildId: string | null;
    model: string | null;
    mode: AgentMode | null;
    forkOfContainerId: string | null;
    forkAtNodeId: string | null;
    summary: string | null;
    summaryThroughNodeId: string | null;
    createdAt: string | null;
}

export interface ChatTranscriptDocument {
    meta: ChatMeta;
    /** Every node, in creation order — ids are uuidv7, so key order is creation order. */
    nodes: ChatNode[];
}

/** Every entry of a map as plain records, in key order. */
function entries(map: AnyMap): [string, Record<string, unknown>][] {
    const plain = record(map.toJSON()) ?? {};
    return Object.entries(plain)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .flatMap(([id, value]) => {
            const data = record(value);
            return data ? [[id, data] as [string, Record<string, unknown>]] : [];
        });
}

/**
 * The steps of every node, by node id, in rail order.
 *
 * Sorted numerically rather than by string: `10` sorts before `2` lexically, and a rail whose rows
 * are in the wrong order is a transcript that reads as a different conversation.
 */
function stepsByNode(doc: LoroDoc): Map<string, ChatStep[]> {
    const collected = new Map<string, { index: number; step: ChatStep }[]>();
    const plain = record(stepsOf(doc).toJSON()) ?? {};
    for (const [key, value] of Object.entries(plain)) {
        const cut = key.lastIndexOf(".");
        if (cut <= 0) {
            continue;
        }
        const nodeId = key.slice(0, cut);
        const index = Number(key.slice(cut + 1));
        if (!Number.isInteger(index) || index < 0) {
            continue;
        }
        // Parsed rather than cast: a step shape written by an older build should degrade to one
        // missing row rather than to a transcript that will not render.
        const parsed = chatStepSchema.safeParse(value);
        if (!parsed.success) {
            continue;
        }
        const list = collected.get(nodeId) ?? [];
        list.push({ index, step: parsed.data });
        collected.set(nodeId, list);
    }
    const ordered = new Map<string, ChatStep[]>();
    for (const [nodeId, list] of collected) {
        ordered.set(
            nodeId,
            list.sort((a, b) => a.index - b.index).map((entry) => entry.step)
        );
    }
    return ordered;
}

/** The chat's own state, defensively. */
export function readChatMeta(doc: LoroDoc): ChatMeta {
    const meta = record(metaOf(doc).toJSON()) ?? {};
    const mode = str(meta.mode);
    return {
        activeChildId: strOrNull(meta.activeChildId),
        model: strOrNull(meta.model),
        mode: mode === "auto" || mode === "ask" ? mode : null,
        forkOfContainerId: strOrNull(meta.forkOfContainerId),
        forkAtNodeId: strOrNull(meta.forkAtNodeId),
        summary: typeof meta.summary === "string" ? meta.summary : null,
        summaryThroughNodeId: strOrNull(meta.summaryThroughNodeId),
        createdAt: strOrNull(meta.createdAt)
    };
}

/**
 * The whole transcript. Never throws: a node that does not validate is dropped, and a document with
 * nothing in it is an empty conversation rather than an error.
 */
export function readChatTranscript(doc: LoroDoc, chatId: string): ChatTranscriptDocument {
    const steps = stepsByNode(doc);
    const nodes: ChatNode[] = [];
    for (const [id, data] of entries(nodesOf(doc))) {
        const parsed = chatNodeSchema.safeParse({
            id,
            chatId,
            parentId: strOrNull(data.parentId),
            activeChildId: strOrNull(data.activeChildId),
            role: data.role,
            content: typeof data.content === "string" ? data.content : "",
            steps: steps.get(id) ?? [],
            status: data.status,
            model: strOrNull(data.model),
            error: typeof data.error === "string" && data.error.length > 0 ? data.error : null,
            context: ids(data.context),
            containerId: strOrNull(data.containerId),
            createdAt: str(data.createdAt) ?? new Date(0).toISOString()
        });
        if (parsed.success) {
            nodes.push(parsed.data);
        }
    }
    return { meta: readChatMeta(doc), nodes };
}

/** One node, or undefined. Reads the whole document, which is what every caller here does. */
export function readChatNode(doc: LoroDoc, chatId: string, nodeId: string): ChatNode | undefined {
    return readChatTranscript(doc, chatId).nodes.find((node) => node.id === nodeId);
}

/**
 * The conversation as it is displayed: the chat's active child, then `activeChildId` all the way
 * down.
 *
 * Bounded by the node count. A cycle in the pointers would otherwise be an infinite loop, and the
 * pointers are written by three different operations.
 */
export function readChatActivePath(doc: LoroDoc, chatId: string): ChatNode[] {
    const { meta, nodes } = readChatTranscript(doc, chatId);
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const path: ChatNode[] = [];
    let current = meta.activeChildId ? byId.get(meta.activeChildId) : undefined;
    for (let depth = 0; current && depth <= nodes.length; depth += 1) {
        path.push(current);
        current = current.activeChildId ? byId.get(current.activeChildId) : undefined;
    }
    return path;
}

// --- writing ---------------------------------------------------------------------------------------

/** Patches the chat's own state. Absent keys are left alone; explicit nulls are written. */
export function writeChatMeta(doc: LoroDoc, patch: Partial<ChatMeta>): void {
    const meta = metaOf(doc);
    for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) {
            meta.set(key, value);
        }
    }
}

/**
 * Writes a node's scalars. `steps` are {@link writeChatSteps}' business, and `content` is one of these:
 * it is assigned whole, once, and does not accumulate across rounds.
 */
export function writeChatNode(doc: LoroDoc, node: ChatNodeInput): void {
    const nodes = nodesOf(doc);
    const existing = record(nodes.get(node.id));
    nodes.set(node.id, {
        parentId: node.parentId,
        // A node's active child is set by `link`, not by whoever is writing the node's own fields: an
        // upsert at every round of a turn would otherwise keep clearing the pointer the round before
        // had set.
        activeChildId: node.activeChildId !== undefined ? node.activeChildId : (existing?.activeChildId ?? null),
        role: node.role,
        content: node.content,
        status: node.status,
        model: node.model,
        error: node.error,
        context: node.context,
        containerId: node.containerId,
        createdAt: node.createdAt
    });
}

/** Points a node at the child that continues the conversation. */
export function linkChatNode(doc: LoroDoc, parentId: string, childId: string | null): void {
    const nodes = nodesOf(doc);
    const existing = record(nodes.get(parentId));
    if (!existing) {
        return;
    }
    nodes.set(parentId, { ...existing, activeChildId: childId });
}

/**
 * Stores a node's rail, writing **only what changed**.
 *
 * This is the function the whole layout is shaped around. Writing `steps` as one value on the node
 * would make a turn quadratic in its own rounds (see the header); writing every key every round would
 * do the same thing one level down. So each position is compared against what the document already
 * holds and skipped when it is equal, which makes an ordinary appending round cost exactly one key.
 *
 * The comparison is a `JSON.stringify` of both sides. That is the honest cost of not keeping a stamp
 * cache beside the document — it is linear in the rail, it happens once per round rather than per
 * keystroke, and `writeElements` in the excalidraw plugin is the same idea with the cache.
 */
export function writeChatSteps(doc: LoroDoc, nodeId: string, steps: readonly ChatStep[]): void {
    const map = stepsOf(doc);
    for (let index = 0; index < steps.length; index += 1) {
        const key = stepKey(nodeId, index);
        const next = steps[index]!;
        const held = map.get(key);
        if (held !== undefined && JSON.stringify(held) === JSON.stringify(next)) {
            continue;
        }
        map.set(key, next as unknown as Record<string, unknown>);
    }
    // A rail can shrink: `runtime.ts` splices a parked call out before re-appending it, so the tail
    // has to go rather than linger as a duplicate row nobody wrote.
    for (let index = steps.length; ; index += 1) {
        const key = stepKey(nodeId, index);
        if (map.get(key) === undefined) {
            break;
        }
        map.delete(key);
    }
}

/** Everything a node owns, for a delete or a fork that did not inherit it. */
export function removeChatNode(doc: LoroDoc, nodeId: string): void {
    nodesOf(doc).delete(nodeId);
    const map = stepsOf(doc);
    for (const key of Object.keys(record(map.toJSON()) ?? {})) {
        if (key.startsWith(`${nodeId}.`)) {
            map.delete(key);
        }
    }
}

/** Whether anything has been said in this chat yet. */
export function chatIsEmpty(doc: LoroDoc): boolean {
    return nodesOf(doc).size === 0;
}
