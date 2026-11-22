import type { Chat, ChatNode, ChatStep } from "@note/protocol";
import { triggerRef, type ComputedRef, type Ref, type ShallowRef } from "vue";
import type { UnsentPrompt } from "./unsent.js";

/**
 * One chat session's message tree: the state every operation of a session shares, the pointer work
 * that edits it, and the active conversation read off it with the running turn laid over.
 *
 * Its own module because it is the data the gestures in `state.ts` act on and nothing more — none of
 * it sends, fetches or listens.
 */

/** A message as the timeline renders it, with everything the version switcher needs. */
export interface ChatTurn {
    node: ChatNode;
    /** True while this is the answer being streamed rather than a stored one. */
    streaming: boolean;
    /** This message and its siblings — the versions of this turn — oldest first. */
    versions: ChatNode[];
    /** Which of them is showing. */
    version: number;
}

/** What a turn looks like while it is happening. Discarded when the settled node arrives. */
export interface LiveTurn {
    nodeId: string;
    parentId: string;
    /**
     * What the model has said **in the round it is in** — the answer, unless a tool call follows, in
     * which case it was narration and becomes a `said` row on the rail. Both buffers empty at every
     * call for the same reason: a round is over, and what it produced is now a row.
     */
    answer: string;
    thinking: string;
    steps: ChatStep[];
    startedAt: number;
}

/**
 * What the functions of one chat session share — the state `createChatSession` used to close over,
 * made an explicit object so each operation can be a function of its own below.
 */
export interface SessionState {
    readonly chatId: string;
    readonly chat: Ref<Chat | undefined>;
    /** Every node of the tree, including the versions that are not on the active path. */
    readonly nodes: ShallowRef<Map<string, ChatNode>>;
    readonly live: Ref<LiveTurn | undefined>;
    readonly loading: Ref<boolean>;
    /** See the declaration in `createChatSession`. */
    readonly unsent: Ref<UnsentPrompt | undefined>;
    readonly steering: Ref<{ id: string; text: string }[]>;
    /** The active conversation, root first ({@link buildTurns}). */
    readonly turns: ComputedRef<ChatTurn[]>;
    /** The context the *next* turn carries; set by the panel from its view group. */
    context: string[];
    loaded: boolean;
    refreshing: Promise<void> | undefined;
}

/** Stores or replaces one node of the tree, and tells the views the tree changed. */
export function putNode(s: SessionState, node: ChatNode): void {
    s.nodes.value.set(node.id, node);
    triggerRef(s.nodes);
}

/** Points a parent — or the chat itself, for a root — at its new active child. */
export function linkNode(s: SessionState, parentId: string | null, childId: string): void {
    if (parentId === null) {
        if (s.chat.value) {
            s.chat.value = { ...s.chat.value, activeChildId: childId };
        }
        return;
    }
    const parent = s.nodes.value.get(parentId);
    if (parent) {
        s.nodes.value.set(parentId, { ...parent, activeChildId: childId });
        triggerRef(s.nodes);
    }
}

/** The children of a branch point, oldest first — the versions the switcher walks. */
export function childrenOf(s: SessionState, parentId: string | null): ChatNode[] {
    return [...s.nodes.value.values()]
        .filter((node) => node.parentId === parentId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * A live turn again, built from the node the server has stored.
 *
 * The inverse of what `parked` does. A window that watched a turn stop on a question threw its
 * live turn away — correctly: nothing was streaming, and the stored node was the whole truth —
 * and the events of every round *after* the answer then had nothing to be applied to. They were
 * dropped, and the transcript went on saying "Waiting for you" until the turn settled.
 *
 * The stored node is where to start from rather than an empty turn: it is a round old at worst,
 * and `overlay` takes the longer of the two, so starting empty would make the answer so far
 * disappear until the next token arrived.
 */
export function revive(s: SessionState, nodeId: string): LiveTurn | undefined {
    const node = s.nodes.value.get(nodeId);
    if (!node || node.role !== "agent" || node.parentId === null) {
        return undefined;
    }
    return {
        nodeId: node.id,
        parentId: node.parentId,
        answer: node.content,
        thinking: "",
        steps: node.steps,
        startedAt: Date.now()
    };
}

/** The stored node, with whatever this window has watched arrive since it was written. */
function overlay(node: ChatNode, running: LiveTurn): ChatNode {
    const steps = running.thinking.trim()
        ? [...running.steps, { kind: "thinking" as const, text: running.thinking }]
        : running.steps;
    return {
        ...node,
        content: running.answer.length > node.content.length ? running.answer : node.content,
        steps: steps.length >= node.steps.length ? steps : node.steps
    };
}

/**
 * The active conversation, root first, as the timeline draws it: the path the pointers describe, with
 * the turn in flight laid over it.
 */
export function buildTurns(s: SessionState): ChatTurn[] {
    const list: ChatTurn[] = [];
    let parentId: string | null = null;
    let currentId = s.chat.value?.activeChildId ?? null;
    // Bounded by the node count: the pointers are written by four different operations and a cycle
    // among them would otherwise hang the render rather than show a wrong conversation.
    for (let depth = 0; currentId && depth <= s.nodes.value.size; depth += 1) {
        const node: ChatNode | undefined = s.nodes.value.get(currentId);
        if (!node) {
            break;
        }
        const versions = childrenOf(s, parentId);
        const unfinishedNode = node.status === "running" || node.status === "awaiting";
        list.push({
            // The stored node is a **round** old at worst (ADR 0009): the server writes it at
            // every round boundary, and the tokens between those boundaries only exist on the
            // socket. So when this window is watching the same turn, what it has seen is laid
            // over what was stored — and "laid over" means the longer of the two, because a
            // window that joined late has seen less than the row holds and one that has been
            // here all along has seen more.
            node: unfinishedNode && s.live.value?.nodeId === node.id ? overlay(node, s.live.value) : node,
            // A stored node can be unfinished: a window that reloaded mid-turn reads one, and it
            // should still offer Stop and "answer now" rather than the copy buttons that belong
            // to a settled answer.
            streaming: unfinishedNode,
            versions,
            version: Math.max(
                0,
                versions.findIndex((candidate) => candidate.id === node.id)
            )
        });
        parentId = node.id;
        currentId = node.activeChildId;
    }

    // The turn in flight, which has no stored node yet. Appended only when it belongs at the end
    // of *this* path — a turn started on a branch the user has since switched away from keeps
    // streaming into that branch, and showing it here would attach it to the wrong prompt.
    const running = s.live.value;
    if (running && (list.at(-1)?.node.id === running.parentId || list.length === 0)) {
        list.push({
            node: {
                id: running.nodeId,
                chatId: s.chatId,
                parentId: running.parentId,
                activeChildId: null,
                role: "agent",
                content: running.answer,
                steps: running.thinking.trim()
                    ? [...running.steps, { kind: "thinking", text: running.thinking }]
                    : running.steps,
                // A running turn has no document yet: it is written when the answer settles.
                containerId: null,
                status: "running",
                model: s.chat.value?.model ?? null,
                error: null,
                context: [],
                createdAt: new Date(running.startedAt).toISOString()
            },
            streaming: true,
            versions: [],
            version: 0
        });
    }
    return list;
}

/** True while the transcript's last word is an answer the server has not finished writing. */
export function unfinished(s: SessionState): boolean {
    const last = s.turns.value.at(-1)?.node;
    return last?.status === "running" || last?.status === "awaiting";
}
