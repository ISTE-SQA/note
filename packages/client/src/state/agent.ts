import { connection } from "@/lib/connection";
import { importMessageTables } from "@/state/message-tables";
import { logger } from "@/lib/logger";
import { api, authStatus } from "@/state/auth";
import { rootColumns, tabCount } from "@/lib/layout-tree";
import {
    activateTab,
    activeLayout,
    agentTab,
    agentVisible,
    ensureViewGroupsLoaded,
    openBlankTab,
    openBlankTabAside,
    setTabContainer
} from "@/state/layout";
import { paneAreaWidth } from "@/state/shell";
import type {
    AgentEvent,
    AgentMode,
    AgentModel,
    ApprovalAnswer,
    ApprovalRequest,
    Chat,
    ChatNode,
    ChatStep,
    ChatSummary
} from "@note/protocol";
import { useLocalStorage, type RemovableRef } from "@vueuse/core";
import { computed, nextTick, ref, shallowRef, triggerRef, watch, type ComputedRef, type Ref } from "vue";
import { toast } from "vue-sonner";

/**
 * The agent's chats, client side (Note.md §8.1).
 *
 * A chat is a **tree of messages**, and this module is the tree plus the one turn that may be running
 * in it. The three things the UI can do to the tree are all pointer work:
 *
 *  - **edit** a prompt or **retry** an answer — send again with the *same parent*, which makes the new
 *    turn a sibling of the old one and turns on the `< 1/2 >` switcher;
 *  - **switch** between those siblings — bend one pointer, and the whole conversation below it comes
 *    back with it, because the conversation *is* the path the pointers describe;
 *  - **fork** at a message — copy the path down to it into a new chat container and carry on there.
 *
 * Nothing is ever deleted by any of them. An edited prompt is still in the tree, with its answer, one
 * arrow-click away — which is the property that makes editing safe enough to do casually.
 *
 * One session per chat container, cached: the agent panel and a chat open in a tab are two views of
 * the same conversation and must not be two copies of it.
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
interface LiveTurn {
    nodeId: string;
    parentId: string;
    answer: string;
    thinking: string;
    steps: ChatStep[];
    startedAt: number;
}

export interface ChatSession {
    readonly chatId: string;
    readonly chat: Ref<Chat | undefined>;
    /** The active conversation, root first. */
    readonly turns: ComputedRef<ChatTurn[]>;
    readonly loading: Ref<boolean>;
    readonly streaming: ComputedRef<boolean>;
    readonly model: ComputedRef<string | undefined>;
    load(): Promise<void>;
    send(text: string, options?: { parentId?: string | null; context?: string[] }): void;
    /** Re-ask an existing prompt with new words: a sibling of the same parent. */
    edit(nodeId: string, text: string): void;
    /** Ask the same thing again: a sibling carrying the same words. */
    retry(nodeId: string): void;
    switchVersion(nodeId: string, version: number): void;
    /** "New chat from here". Resolves to the new chat's container id. */
    fork(nodeId: string): Promise<string | undefined>;
    abort(): void;
    /** "Answer now" — finish from what has been gathered. */
    finalize(): void;
    setModel(model: string | null): Promise<void>;
    /** `auto`, `ask`, or null to follow the user's own default from now on (ADR 0035). */
    setMode(mode: AgentMode | null): Promise<void>;
    /** Seeds a chat that was just created, so a new conversation renders without a round trip. */
    adopt(chat: Chat): void;
    handle(nodeId: string, event: AgentEvent): void;
}

const sessions = new Map<string, ChatSession>();

/** The session for a chat container, created on first use and shared by every view of it. */
export function chatSession(chatId: string): ChatSession {
    let session = sessions.get(chatId);
    if (!session) {
        session = createChatSession(chatId);
        sessions.set(chatId, session);
    }
    return session;
}

function createChatSession(chatId: string): ChatSession {
    const chat = ref<Chat | undefined>(undefined);
    /** Every node of the tree, including the versions that are not on the active path. */
    const nodes = shallowRef(new Map<string, ChatNode>());
    const live = ref<LiveTurn | undefined>(undefined);
    const loading = ref(false);
    /** The context the *next* turn carries; set by the panel from its view group. */
    let context: string[] = [];
    let loaded = false;

    function put(node: ChatNode): void {
        nodes.value.set(node.id, node);
        triggerRef(nodes);
    }

    /** Points a parent — or the chat itself, for a root — at its new active child. */
    function link(parentId: string | null, childId: string): void {
        if (parentId === null) {
            if (chat.value) {
                chat.value = { ...chat.value, activeChildId: childId };
            }
            return;
        }
        const parent = nodes.value.get(parentId);
        if (parent) {
            nodes.value.set(parentId, { ...parent, activeChildId: childId });
            triggerRef(nodes);
        }
    }

    /** The children of a branch point, oldest first — the versions the switcher walks. */
    function childrenOf(parentId: string | null): ChatNode[] {
        return [...nodes.value.values()]
            .filter((node) => node.parentId === parentId)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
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

    const turns = computed<ChatTurn[]>(() => {
        const list: ChatTurn[] = [];
        let parentId: string | null = null;
        let currentId = chat.value?.activeChildId ?? null;
        // Bounded by the node count: the pointers are written by four different operations and a cycle
        // among them would otherwise hang the render rather than show a wrong conversation.
        for (let depth = 0; currentId && depth <= nodes.value.size; depth += 1) {
            const node: ChatNode | undefined = nodes.value.get(currentId);
            if (!node) {
                break;
            }
            const versions = childrenOf(parentId);
            const unfinishedNode = node.status === "running" || node.status === "awaiting";
            list.push({
                // The stored node is a **round** old at worst (ADR 0049): the server writes it at
                // every round boundary, and the tokens between those boundaries only exist on the
                // socket. So when this window is watching the same turn, what it has seen is laid
                // over what was stored — and "laid over" means the longer of the two, because a
                // window that joined late has seen less than the row holds and one that has been
                // here all along has seen more.
                node: unfinishedNode && live.value?.nodeId === node.id ? overlay(node, live.value) : node,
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
        const running = live.value;
        if (running && (list.at(-1)?.node.id === running.parentId || list.length === 0)) {
            list.push({
                node: {
                    id: running.nodeId,
                    chatId,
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
                    model: chat.value?.model ?? null,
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
    });

    /** True while the transcript's last word is an answer the server has not finished writing. */
    function unfinished(): boolean {
        const last = turns.value.at(-1)?.node;
        return last?.status === "running" || last?.status === "awaiting";
    }

    async function load(): Promise<void> {
        if (loaded || loading.value) {
            return;
        }
        loading.value = true;
        try {
            const transcript = await api.chatTranscript(chatId);
            chat.value = transcript.chat;
            const map = new Map<string, ChatNode>();
            for (const node of transcript.nodes) {
                map.set(node.id, node);
            }
            nodes.value = map;
            loaded = true;
        } catch (error) {
            report("Could not open this chat", error);
        } finally {
            loading.value = false;
        }
    }

    function send(text: string, options: { parentId?: string | null; context?: string[] } = {}): void {
        const body = text.trim();
        // A turn the server is still carrying counts, whether or not this window can see it stream:
        // the server refuses a second one in the same chat, and asking for one would be an error the
        // person never caused.
        if (!body || live.value || unfinished()) {
            return;
        }
        const parentId = options.parentId !== undefined ? options.parentId : (turns.value.at(-1)?.node.id ?? null);
        if (options.context) {
            context = options.context;
        }

        const userNodeId = crypto.randomUUID();
        const agentNodeId = crypto.randomUUID();

        // Rendered before the server has heard about it. The `accepted` event replaces this node with
        // the stored one a moment later; until then the person sees what they just typed, which is the
        // whole point of an optimistic write.
        put({
            id: userNodeId,
            chatId,
            parentId,
            activeChildId: null,
            role: "user",
            content: body,
            steps: [],
            status: "done",
            model: null,
            // Filled in by the stored node a moment later, once the server has written the page.
            containerId: null,
            error: null,
            context,
            createdAt: new Date().toISOString()
        });
        link(parentId, userNodeId);
        live.value = {
            nodeId: agentNodeId,
            parentId: userNodeId,
            answer: "",
            thinking: "",
            steps: [],
            startedAt: Date.now()
        };

        connection.send({
            channel: "agent",
            type: "agentSend",
            chatId,
            userNodeId,
            agentNodeId,
            parentId,
            text: body,
            ...(chat.value?.model ? { model: chat.value.model } : {}),
            context
        });
    }

    function edit(nodeId: string, text: string): void {
        const node = nodes.value.get(nodeId);
        if (!node || node.role !== "user") {
            return;
        }
        // The same parent, which is what makes this a *version* of the turn rather than a new one.
        send(text, { parentId: node.parentId, context: node.context });
    }

    function retry(nodeId: string): void {
        const node = nodes.value.get(nodeId);
        if (!node) {
            return;
        }
        // Retrying an answer means asking its question again, so the prompt above it is the subject.
        const prompt = node.role === "user" ? node : nodes.value.get(node.parentId ?? "");
        if (prompt?.role === "user") {
            send(prompt.content, { parentId: prompt.parentId, context: prompt.context });
        }
    }

    function switchVersion(nodeId: string, version: number): void {
        const node = nodes.value.get(nodeId);
        if (!node) {
            return;
        }
        const versions = childrenOf(node.parentId);
        const chosen = versions[version];
        if (!chosen || chosen.id === nodeId) {
            return;
        }
        link(node.parentId, chosen.id);
        // Best-effort: the switch is a local truth the moment it is clicked, and a failed write means
        // the next reload opens on the other version — not that the click did nothing.
        void api
            .setActiveChatNode(chatId, { parentId: node.parentId, childId: chosen.id })
            .catch((error: unknown) => logger.warn("could not persist the active chat branch", error));
    }

    async function fork(nodeId: string): Promise<string | undefined> {
        try {
            const forked = await api.forkChat(chatId, { atNodeId: nodeId });
            return forked.containerId;
        } catch (error) {
            report("Could not fork this chat", error);
            return undefined;
        }
    }

    function abort(): void {
        if (live.value) {
            connection.send({ channel: "agent", type: "agentAbort", chatId });
        }
    }

    function finalize(): void {
        if (live.value) {
            connection.send({ channel: "agent", type: "agentFinalize", chatId });
        }
    }

    async function setModel(model: string | null): Promise<void> {
        const previous = chat.value;
        if (previous) {
            chat.value = { ...previous, model };
        }
        try {
            chat.value = await api.updateChat(chatId, { model });
        } catch (error) {
            chat.value = previous;
            report("Could not change the model", error);
        }
    }

    /**
     * The mode is written to the chat rather than held here, because it is a fact about the
     * conversation and every window of it has to agree — including one that was open before the
     * change. Optimistic, like the model, and rolled back the same way.
     */
    async function setMode(mode: AgentMode | null): Promise<void> {
        const previous = chat.value;
        if (previous) {
            chat.value = { ...previous, mode, effectiveMode: mode ?? previous.effectiveMode };
        }
        try {
            chat.value = await api.updateChat(chatId, { mode });
        } catch (error) {
            chat.value = previous;
            report("Could not change the mode", error);
        }
    }

    /**
     * One event of the running turn. Every window of the same user receives these, including windows
     * that did not start the turn — which is why an `accepted` event can arrive for a turn this
     * session knows nothing about, and is treated as a perfectly ordinary message to adopt.
     */
    /**
     * What happens to a message once it has settled and been written into a document: its markdown
     * tables become table containers, and the transcript is told what the page says now.
     *
     * Both halves of the turn, because a table pasted into a question is as much an import as one the
     * model wrote. Failure is swallowed by `importMessageTables` — the conversation is on screen
     * either way, and the editor's own importer picks up anything missed the next time the page is
     * opened.
     */
    async function settle(node: ChatNode): Promise<void> {
        const parent = node.parentId ? nodes.value.get(node.parentId) : undefined;
        for (const message of [parent, node]) {
            if (message?.containerId) {
                await importMessageTables(message.containerId);
            }
        }
    }

    function handle(nodeId: string, event: AgentEvent): void {
        switch (event.kind) {
            case "accepted":
                put(event.node);
                link(event.node.parentId, event.node.id);
                if (!live.value) {
                    live.value = {
                        nodeId,
                        parentId: event.node.id,
                        answer: "",
                        thinking: "",
                        steps: [],
                        startedAt: Date.now()
                    };
                }
                break;
            case "thinking":
                if (live.value) {
                    live.value = { ...live.value, thinking: live.value.thinking + event.delta };
                }
                break;
            case "delta":
                if (live.value) {
                    live.value = { ...live.value, answer: live.value.answer + event.text };
                }
                break;
            case "tool": {
                const running = live.value;
                if (!running) {
                    break;
                }
                // The `running` step and the `done` step are the same call: matched on `callId` so the
                // row grows a result and a duration in place instead of appearing twice.
                const step = event.step;
                const steps =
                    step.kind === "tool"
                        ? [...running.steps.filter((held) => held.kind !== "tool" || held.callId !== step.callId), step]
                        : [...running.steps, step];
                // A thinking block that preceded a tool call is finished by it: it is a separate row.
                const thinking = running.thinking.trim();
                live.value = {
                    ...running,
                    thinking: "",
                    steps: thinking ? [{ kind: "thinking", text: thinking }, ...steps] : steps
                };
                break;
            }
            case "summarised":
                // The conversation was compacted before this turn ran (ADR 0050). The chat carries the
                // summary, so the timeline can say what the answers are standing on.
                if (chat.value) {
                    chat.value = { ...chat.value, summary: event.summary, summaryThrough: event.through };
                }
                break;
            case "parked":
                // The turn stopped on a question (ADR 0049). The node is authoritative and carries
                // everything the timeline needs, including the step that says what is being asked;
                // the live turn goes away because nothing is streaming any more. The composer stays
                // shut, because the node's own `awaiting` status is what `streaming` reads.
                put(event.node);
                link(event.node.parentId, event.node.id);
                live.value = undefined;
                break;
            case "done":
            case "error": {
                put(event.node);
                link(event.node.parentId, event.node.id);
                live.value = undefined;
                if (event.kind === "error") {
                    logger.warn("the agent turn failed", event.message);
                }
                // The answer is a page now (ADR 0051), and a model answers "compare these three" with
                // pipe syntax — which is an import format in this product, not a table. Converted here
                // rather than by every window that sees the answer: this is the one that asked, and two
                // of them rewriting the same range would make two tables and an unreadable merge.
                void settle(event.node);
                break;
            }
        }
    }

    return {
        chatId,
        chat,
        turns,
        loading,
        /**
         * Whether this conversation is in the middle of a turn.
         *
         * Not only "is a stream arriving": since ADR 0049 the answer is in the transcript from its
         * first round, so a window that reloaded mid-turn — or one that never saw the stream at all —
         * finds an agent node with `running` or `awaiting` on it and must keep the composer shut for
         * the same reason the streaming one does.
         */
        streaming: computed(() => live.value !== undefined || unfinished()),
        model: computed(() => chat.value?.model ?? undefined),
        load,
        send,
        edit,
        retry,
        switchVersion,
        fork,
        abort,
        finalize,
        setModel,
        setMode,
        adopt(seeded: Chat): void {
            chat.value = seeded;
            loaded = true;
        },
        handle
    };
}

function report(message: string, error: unknown): void {
    logger.warn(message, error);
    toast.error(message, { description: error instanceof Error ? error.message : undefined });
}

// --- the agent's tab ---------------------------------------------------------------------------------

/**
 * The agent is a **tab** (§8.1), and this is everything that follows from that.
 *
 * It used to be a split pane on the right with a header of its own, which made it the one part of the
 * shell that did not obey the shell's own rules: it could not be moved, split, reordered or dragged to
 * a second monitor's pane, it needed a button to be "opened as a tab" — an admission that the tab was
 * the better shape — and it spent a strip of every window on a title bar saying "Agent" beside a close
 * button the tab strip already provides. A conversation is a thing you look at, so it goes where the
 * things you look at go, and the corner button is the door to it rather than a panel toggle.
 *
 * The tab exists before the conversation does. `layout.kind === "chat"` with no container is a draft:
 * an empty transcript with a live composer, costing nothing, because a conversation begins when
 * somebody says something. The first message creates the container and points this same tab at it.
 */

/**
 * The conversation the agent's button goes back to, remembered per browser.
 *
 * Remembered because the agent is a place people leave and return to: pressing the button and finding
 * an empty chat where a half-finished conversation was is a small betrayal. It is only an id, so a
 * chat that has since been deleted or shared away simply fails to load and a draft opens in its place.
 */
export const lastChatId: RemovableRef<string | null> = useLocalStorage<string | null>("note.agent-chat", null);

export const recentChats: Ref<ChatSummary[]> = ref([]);

export async function refreshRecentChats(): Promise<void> {
    try {
        recentChats.value = await api.listChats();
    } catch (error) {
        logger.warn("could not list recent chats", error);
    }
}

/**
 * Bumped by every request for the agent, including the ones made while its tab is already in front.
 *
 * A flag cannot express "asked again" — a watcher on a boolean that is already `true` never fires —
 * and asking again is exactly what pressing the button a second time means: put the cursor in the box.
 */
export const agentRequests: Ref<number> = ref(0);

/**
 * Says "again" — after the layout has caught up.
 *
 * The order matters and is easy to get wrong. Whoever answers this reads whether it is the tab in
 * front, and that reaches it as a prop: activating a tab and bumping the counter in the same tick has
 * the listener asking the question one render too early and deciding, correctly for the frame it is
 * looking at, that the request was not for it.
 */
async function askAgain(): Promise<void> {
    await nextTick();
    agentRequests.value += 1;
}

/**
 * Where a *new* agent tab goes: a column of its own at the right-hand edge of the layout, beside
 * everything that is open, so that asking about what you are reading does not cover it up.
 *
 * A tab in the pane that is already there is the fallback, and only that — the window is too narrow
 * to hold both, and a conversation squeezed into 300 pixels beside a document squeezed into 300 more
 * is worse than either of them alone. The numbers are the point at which that becomes true:
 * {@link agentColumnMin} is where the composer stops being a place to write a paragraph, and
 * {@link paneMinWidth} is what the panes already open have to keep for the split to be an
 * improvement rather than a squeeze.
 */
const agentColumnShare = 0.32;
const agentColumnMin = 380;
const agentColumnMax = 560;
const paneMinWidth = 420;

/** The fraction of the window a new agent column should take, or `undefined` if it does not fit. */
function agentColumn(): number | undefined {
    const layout = activeLayout.value;
    const width = paneAreaWidth.value;
    if (!layout || width === 0 || tabCount(layout) === 0) {
        // Nothing is open yet, so there is nothing to open *beside*: the pane that is there is
        // showing the start page, and halving it would leave a blank page next to the conversation.
        return undefined;
    }
    const column = Math.min(agentColumnMax, Math.max(agentColumnMin, width * agentColumnShare));
    return width - column >= rootColumns(layout) * paneMinWidth ? column / width : undefined;
}

/** Makes the agent's tab, in its own column when the window can afford one. */
async function openAgentTab(): Promise<string | undefined> {
    const share = agentColumn();
    return share === undefined ? openBlankTab("chat") : openBlankTabAside("chat", { share });
}

/**
 * The agent on screen with **nothing in it** — nothing said yet, waiting for a first question.
 *
 * This, and not {@link agentVisible}, is when the shell's floating button has nothing left to offer:
 * the door is open and the room behind it is empty. With a conversation on screen the button still
 * means something — *ask something else* — and hiding it there left the one place where a new chat is
 * the obvious next thing to want as the one place with no button for it.
 *
 * Empty is emptiness, not the absence of a container: a chat with no messages and a draft with no
 * chat are the same screen (`ChatView` draws one template for both), so they answer the same here.
 * A session nobody has opened yet is not called empty — it is unknown, and the button showing for a
 * moment longer is the cheaper mistake.
 */
export const agentBlank: ComputedRef<boolean> = computed(() => {
    const open = agentTab.value;
    if (!open || !agentVisible.value) {
        return false;
    }
    if (!open.containerId) {
        return true;
    }
    const session = sessions.get(open.containerId);
    return session !== undefined && !session.loading.value && session.turns.value.length === 0;
});

/**
 * Opens the agent: its tab if the group has one, the conversation it was last in if not, and a draft
 * if there is no such conversation. The corner button and the double-tap-Shift binding both land here.
 *
 * With a conversation already on screen it means **a new one** instead. The button is a door, and the
 * one thing a door cannot do is lead where you already are: standing in a finished conversation, "the
 * agent" is not the answer to what the button is for — asking something else is. Nothing is lost by
 * it, for the same reason `newChat` costs nothing: the conversation it replaces is a container, one
 * row in the sidebar and one entry in the recent list away.
 */
export async function openAgent(): Promise<void> {
    await ensureViewGroupsLoaded();

    const open = agentTab.value;
    if (open) {
        if (agentVisible.value && !agentBlank.value) {
            await newChat();
            return;
        }
        // Open but behind another tab, or already blank: bring it forward as it is. Wiping a
        // conversation the user cannot currently see would be a surprise, not a shortcut.
        activateTab(open.paneId, open.tabId);
        await askAgain();
        return;
    }

    const remembered = lastChatId.value;
    if (remembered) {
        try {
            await chatSession(remembered).load();
            await openChatTab(remembered);
            return;
        } catch {
            // Deleted, or no longer readable. A draft rather than an error about a chat the user has
            // probably forgotten they had.
            lastChatId.value = null;
        }
    }
    await openAgentTab();
}

/** Puts a conversation in the agent's tab, making that tab if the group has not got one. */
async function openChatTab(containerId: string): Promise<void> {
    lastChatId.value = containerId;
    const open = agentTab.value;
    if (open) {
        setTabContainer(open.tabId, containerId);
        activateTab(open.paneId, open.tabId);
        return;
    }
    const tabId = await openAgentTab();
    if (tabId) {
        setTabContainer(tabId, containerId);
    }
}

/** The recent-chats menu: show one of them where the agent already is. */
export function showChat(containerId: string): void {
    void openChatTab(containerId);
}

/**
 * "New chat" — the agent's tab goes back to being a draft, in place.
 *
 * Nothing is created and nothing is destroyed: the conversation that was there is a container with a
 * row in the sidebar and an entry in the recent list, exactly where it was a moment ago.
 */
export async function newChat(): Promise<void> {
    lastChatId.value = null;
    const open = agentTab.value;
    if (open) {
        setTabContainer(open.tabId, null);
        activateTab(open.paneId, open.tabId);
        await askAgain();
        return;
    }
    await openAgentTab();
}

/**
 * Makes a chat container. The one place a conversation comes into existence.
 *
 * The session is seeded from the response rather than fetched: a brand-new chat has nothing to load,
 * and a round trip here would leave whoever is about to send the first message looking at a blank.
 */
export async function createChat(): Promise<string | undefined> {
    try {
        const chat = await api.createChat({});
        chatSession(chat.containerId).adopt(chat);
        void refreshRecentChats();
        return chat.containerId;
    } catch (error) {
        report("Could not start a chat", error);
        return undefined;
    }
}

/** True while a first message is waiting for its container. There is nothing to type into yet. */
export const draftChatPending: Ref<boolean> = ref(false);

/**
 * Turns a draft into a real conversation, in the tab the draft is in.
 *
 * Called by the draft's composer *as it sends*, so the round trip happens between pressing Enter and
 * the message appearing rather than when the tab was opened.
 */
export async function startDraftChat(tabId: string): Promise<string | undefined> {
    draftChatPending.value = true;
    try {
        const containerId = await createChat();
        if (containerId) {
            lastChatId.value = containerId;
            setTabContainer(tabId, containerId);
        }
        return containerId;
    } finally {
        draftChatPending.value = false;
    }
}

// --- the models on offer ---------------------------------------------------------------------------

export const agentModels: Ref<AgentModel[]> = ref([]);
/** Which provider is answering. `mock` is worth saying out loud rather than pretending otherwise. */
export const agentProvider: Ref<"mock" | "litellm" | undefined> = ref(undefined);

let modelsLoad: Promise<void> | undefined;

export function ensureAgentModelsLoaded(): Promise<void> {
    if (authStatus.value !== "authenticated") {
        return Promise.resolve();
    }
    modelsLoad ??= api
        .agentModels()
        .then((response) => {
            agentModels.value = response.models;
            agentProvider.value = response.provider;
        })
        .catch((error: unknown) => {
            modelsLoad = undefined;
            logger.warn("could not load the agent's models", error);
        });
    return modelsLoad;
}

/** The default model's id, for a chat that has not chosen one. */
export const defaultModel: ComputedRef<string | undefined> = computed(
    () => agentModels.value.find((model) => model.isDefault)?.id ?? agentModels.value[0]?.id
);

/**
 * Everything the assistant is waiting to be told (ADR 0035).
 *
 * A list rather than one, and **not keyed by chat**: an approval belongs to the *person*, which is
 * what makes the same mechanism work for a workflow that has no conversation to ask in (ADR 0037).
 * The dialog shows the oldest one and the rest queue behind it, because two questions on screen at
 * once is two questions nobody reads.
 *
 * Held here rather than in a session, so a request that arrives while the panel is closed is not
 * lost — the turn behind it is blocked either way, and a question nobody can see is how a blocked
 * turn becomes "the agent stopped".
 */
export const pendingApprovals: Ref<ApprovalRequest[]> = ref([]);

/** The one being asked. The rest wait; a queue of dialogs is a queue nobody answers carefully. */
export const currentApproval: ComputedRef<ApprovalRequest | undefined> = computed(() => pendingApprovals.value[0]);

export function answerApproval(requestId: string, answer: ApprovalAnswer): void {
    // Removed optimistically. The server confirms with `approvalAnswered`, and a second window that
    // answered first sends the same frame — which is why the service ignores an id it has settled
    // rather than reporting it as an error.
    pendingApprovals.value = pendingApprovals.value.filter((request) => request.id !== requestId);
    connection.send({ channel: "agent", type: "agentApprove", requestId, answer });
}

/**
 * What is outstanding, from the server.
 *
 * Called on connect, because an approval is pushed over the socket and a window that was opened,
 * reloaded or unsuspended after the push has no other way to learn that a turn is blocked on it. The
 * symptom otherwise is a conversation that appears to have stopped, with the answer in another tab.
 */
export async function refreshApprovals(): Promise<void> {
    try {
        pendingApprovals.value = await api.pendingApprovals();
    } catch (error) {
        logger.debug("could not load pending approvals", error);
    }
}

// --- the one socket listener -------------------------------------------------------------------------

/**
 * A socket that has just come up may be joining a turn that is already blocked on a question.
 *
 * Watched rather than called once at startup, because the interesting case is the *reconnect*: a
 * laptop that slept through the request, a tab restored an hour later, a second window opened after
 * the fact. The push only reaches sockets that were listening when it happened; this closes the gap.
 */
watch(connection.state, (state) => {
    if (state === "open" && authStatus.value === "authenticated") {
        void refreshApprovals();
    }
});

connection.on((message) => {
    if (message.channel !== "agent") {
        return;
    }
    if (message.type === "approvalRequested") {
        // Appended rather than replacing: a turn can stop twice, and a second window is watching the
        // same queue. Ids are unique, so a duplicate push (a reconnect racing the fetch) is dropped.
        if (!pendingApprovals.value.some((request) => request.id === message.request.id)) {
            pendingApprovals.value = [...pendingApprovals.value, message.request];
        }
        return;
    }
    if (message.type === "approvalAnswered") {
        pendingApprovals.value = pendingApprovals.value.filter((request) => request.id !== message.requestId);
        return;
    }
    if (message.type !== "agentEvent") {
        return;
    }
    // Only for chats somebody is looking at: a turn started in another window of the same account
    // streams to this one too, and adopting it into a session nobody has open would build a
    // transcript in memory that no view will ever read.
    sessions.get(message.chatId)?.handle(message.nodeId, message.event);
});
