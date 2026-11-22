import { bound, logger, platform } from "./context.js";
import { api, report } from "./chat-api.js";
import { importMessageTables } from "./message-tables.js";
import {
    buildTurns,
    childrenOf,
    linkNode,
    putNode,
    revive,
    unfinished,
    type ChatTurn,
    type LiveTurn,
    type SessionState
} from "./session-tree.js";
import { readUnsent, writeUnsent, type UnsentPrompt } from "./unsent.js";
import type { PlatformChannel, PluginContext } from "@note/plugin-api";
import type { AgentEvent, AgentMode, Chat, ChatNode, ChatStep } from "@note/protocol";
import { computed, ref, shallowRef, watch, type ComputedRef, type Ref } from "vue";

// Moved out of this module; kept importable from here until the importers name the new paths.
export type { ChatTurn } from "./session-tree.js";
export {
    agentBlank,
    agentButtonLabel,
    agentRequests,
    draftChatPending,
    newChat,
    openAgent,
    recentChats,
    refreshRecentChats,
    showChat,
    startDraftChat
} from "./agent-tab.js";
export { agentModels, agentProvider, defaultModel, ensureAgentModelsLoaded } from "./agent-models.js";

let channel: PlatformChannel | undefined;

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

/**
 * One chat container's conversation as every view of it shares it: the tree, the running turn, and
 * the gestures the UI can make on them.
 */
export interface ChatSession {
    readonly chatId: string;
    readonly chat: Ref<Chat | undefined>;
    /** The active conversation, root first. */
    readonly turns: ComputedRef<ChatTurn[]>;
    readonly loading: Ref<boolean>;
    readonly streaming: ComputedRef<boolean>;
    /**
     * A prompt written with no server, waiting for one. See {@link UnsentPrompt}.
     *
     * The composer is shut while this is set, and the transcript says so on the message itself rather
     * than anywhere else — the person needs to know about *that sentence*, not about the connection.
     */
    readonly unsent: Ref<UnsentPrompt | undefined>;
    /** Which message has not gone anywhere yet, for the row that says so. */
    readonly waitingFor: ComputedRef<string | undefined>;
    readonly model: ComputedRef<string | undefined>;
    /**
     * What was written while the turn ran and has not been read by it yet (the `steer` step).
     *
     * Drawn under the conversation until the turn reads it — its row then arrives on the rail — or
     * until the turn settles without reading it and it comes back as the next prompt.
     */
    readonly steering: Ref<{ id: string; text: string }[]>;
    /** Loads the transcript the first time; every later call re-reads it (see {@link refresh}). */
    load(): Promise<void>;
    /**
     * Re-reads the transcript and lays it over what this window has.
     *
     * A session outlives every view of it, so a conversation reopened after a while is drawn from a
     * tree that may be missing the turn now running in it — and every frame of that turn is addressed
     * to a node the tree does not have.
     */
    refresh(): Promise<void>;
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
    /** A question in this chat has been answered; see {@link turnResuming}. */
    resuming(): void;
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

/**
 * A question in this conversation has been answered, so the turn is about to move again.
 *
 * Called from `approvals.ts`, which is where the answering happens and which knows the chat the
 * question belongs to. Only a session that already exists is told: a request can arrive for a
 * conversation this window has never opened, and making one to mark it as resuming would be a
 * transcript nobody asked for, loaded to be thrown away.
 */
export function turnResuming(chatId: string): void {
    sessions.get(chatId)?.resuming();
}

/**
 * The session for a chat container if one has been made, and none otherwise — for a reader that must
 * not create a transcript just by asking (the agent's tab, in `agent-tab.ts`).
 */
export function knownSession(chatId: string): ChatSession | undefined {
    return sessions.get(chatId);
}

/**
 * Builds a session's state and the watcher that sends a held prompt once the shell is online; each
 * gesture is a function of its own below, over {@link SessionState}.
 */
function createChatSession(chatId: string): ChatSession {
    const chat = ref<Chat | undefined>(undefined);
    /** Every node of the tree, including the versions that are not on the active path. */
    const nodes = shallowRef(new Map<string, ChatNode>());
    const live = ref<LiveTurn | undefined>(undefined);
    const loading = ref(false);
    /**
     * The one prompt this conversation is holding for want of a server.
     *
     * One, not a list. The agent answers a turn at a time and the server refuses a second in the same
     * chat, so a second prompt written offline would be a reply to a conversation that has not
     * happened — the composer is shut while this is set, for the same reason it is shut while a turn
     * is running.
     */
    const unsent = ref<UnsentPrompt | undefined>(undefined);
    const steering = ref<{ id: string; text: string }[]>([]);
    const s: SessionState = {
        chatId,
        chat,
        nodes,
        live,
        loading,
        unsent,
        steering,
        turns: computed<ChatTurn[]>(() => buildTurns(s)),
        context: [],
        loaded: false,
        refreshing: undefined
    };

    sendWhenOnline(s);
    return {
        chatId,
        chat,
        turns: s.turns,
        loading,
        /**
         * Whether this conversation is in the middle of a turn.
         *
         * Not only "is a stream arriving": since ADR 0009 the answer is in the transcript from its
         * first round, so a window that reloaded mid-turn — or one that never saw the stream at all —
         * finds an agent node with `running` or `awaiting` on it and must keep the composer shut for
         * the same reason the streaming one does.
         */
        streaming: computed(() => live.value !== undefined || unfinished(s)),
        /** The prompt this conversation is holding for want of a server, if any. */
        unsent,
        /** The id of the message that has not gone anywhere yet, for the row that says so. */
        waitingFor: computed(() => unsent.value?.userNodeId),
        model: computed(() => chat.value?.model ?? undefined),
        steering,
        load: () => loadTranscript(s),
        refresh: () => refreshTranscript(s),
        send: (text, options) => sendPrompt(s, text, options),
        edit: (nodeId, text) => editPrompt(s, nodeId, text),
        retry: (nodeId) => retryPrompt(s, nodeId),
        switchVersion: (nodeId, version) => switchVersion(s, nodeId, version),
        fork: (nodeId) => forkAt(s, nodeId),
        abort: () => abortTurn(s),
        finalize: () => finalizeTurn(s),
        setModel: (model) => setChatModel(s, model),
        setMode: (mode) => setChatMode(s, mode),
        resuming: () => markResuming(s),
        adopt: (seeded: Chat) => adoptChat(s, seeded),
        handle: (nodeId, event) => handleEvent(s, nodeId, event)
    };
}

/** Sends the prompt the session is holding each time the shell comes online. */
function sendWhenOnline(s: SessionState): void {
    /*
     * Watched rather than hooked to the socket's `welcome`, because what has to be true before a
     * prompt goes is that the *shell* considers itself online — which is `answeringOffline` as well as
     * the socket, since the desktop app can be serving this window out of the local copy with a socket
     * that has not noticed yet (ADR 0041).
     */
    watch(
        // `bound` because a session can be constructed before the plugin is activated — a draft tab
        // exists before there is a conversation in it — and a watcher's source runs immediately.
        () => (bound() ? platform().core.reachability.value : undefined),
        (now) => {
            if (now === "online") {
                drain(s);
            }
        }
    );
}

/** Seeds the session with a chat that was just created, counting its transcript as loaded. */
function adoptChat(s: SessionState, seeded: Chat): void {
    s.chat.value = seeded;
    s.loaded = true;
}

/** The first read of the transcript; once it has happened, a re-read ({@link refreshTranscript}). */
async function loadTranscript(s: SessionState): Promise<void> {
    if (s.loaded) {
        return refreshTranscript(s);
    }
    if (s.loading.value) {
        return;
    }
    s.loading.value = true;
    try {
        const transcript = await api.chatTranscript(s.chatId);
        s.chat.value = transcript.chat;
        const map = new Map<string, ChatNode>();
        for (const node of transcript.nodes) {
            map.set(node.id, node);
        }
        s.nodes.value = map;
        s.loaded = true;
        restoreUnsent(s);
    } catch (error) {
        report("Could not open this chat", error);
    } finally {
        s.loading.value = false;
    }
}

/**
 * The transcript again, laid over this window's copy.
 *
 * The reported failure: reopening a chat while its agent was working showed nothing new until the
 * turn finished. The session is cached for the life of the page and `load` used to return at once
 * the second time, so a reopened conversation was drawn from the tree as it was when first opened —
 * without the running turn's node — and every frame of that turn named a node the tree did not
 * have, found nothing to revive, and was dropped.
 *
 * Merged rather than replaced, so a prompt drawn optimistically a moment ago is not wiped by a read
 * that raced it. And two corrections a re-read can make that no frame will: a live turn the server
 * has settled since (its `done` went to a window that was not listening), and steering the turn
 * has already read.
 */
async function refreshTranscript(s: SessionState): Promise<void> {
    if (!s.loaded) {
        return loadTranscript(s);
    }
    s.refreshing ??= (async () => {
        try {
            const transcript = await api.chatTranscript(s.chatId);
            s.chat.value = transcript.chat;
            const map = new Map(s.nodes.value);
            for (const node of transcript.nodes) {
                map.set(node.id, node);
            }
            s.nodes.value = map;

            const running = s.live.value;
            const stored = running ? map.get(running.nodeId) : undefined;
            if (stored && stored.status !== "running" && stored.status !== "awaiting") {
                s.live.value = undefined;
            }
            const read = new Set(
                transcript.nodes.flatMap((node) => [
                    node.id,
                    ...node.steps.flatMap((step) => (step.kind === "steer" ? [step.id] : []))
                ])
            );
            s.steering.value = s.steering.value.filter((entry) => !read.has(entry.id));
        } catch (error) {
            logger.debug("could not re-read a conversation", error);
        } finally {
            s.refreshing = undefined;
        }
    })();
    return s.refreshing;
}

/**
 * A frame for a turn this window cannot place: re-read, then pick the turn up from what is stored.
 *
 * Only a turn that is still going. The re-read can land after the turn settled, and reviving a
 * settled node would put a spinner under an answer that is finished.
 */
function catchUp(s: SessionState, nodeId: string): void {
    void refreshTranscript(s).then(() => {
        const node = s.nodes.value.get(nodeId);
        if (!s.live.value && (node?.status === "running" || node?.status === "awaiting")) {
            s.live.value = revive(s, nodeId);
        }
    });
}

/**
 * A prompt that outlived the window it was written in.
 *
 * Put back into the tree rather than back into the composer. What somebody wrote is part of the
 * conversation the moment they press Send — putting it back in the box would read as the app
 * having lost it, and would ask them to decide again about something they had already decided.
 *
 * Only when the parent it was written under is still there. A prompt whose branch was edited away
 * on another machine has nowhere to hang, and the transcript is the server's to describe.
 */
function restoreUnsent(s: SessionState): void {
    const prompt = readUnsent(s.chatId);
    if (!prompt) {
        return;
    }
    if (prompt.parentId !== null && !s.nodes.value.has(prompt.parentId)) {
        writeUnsent(s.chatId, undefined);
        return;
    }
    if (s.nodes.value.has(prompt.userNodeId)) {
        // It went after all — the server has it, and this is a record of a moment that has passed.
        writeUnsent(s.chatId, undefined);
        return;
    }
    putNode(s, {
        id: prompt.userNodeId,
        chatId: s.chatId,
        parentId: prompt.parentId,
        activeChildId: null,
        role: "user",
        content: prompt.text,
        steps: [],
        status: "done",
        model: null,
        containerId: null,
        error: null,
        context: prompt.context,
        createdAt: prompt.writtenAt
    });
    linkNode(s, prompt.parentId, prompt.userNodeId);
    s.unsent.value = prompt;
    drain(s);
}

/** A new prompt — or, while a turn is running, steering for it. Drawn at once, then dispatched. */
function sendPrompt(
    s: SessionState,
    text: string,
    options: { parentId?: string | null; context?: string[] } = {}
): void {
    const body = text.trim();
    if (!body || s.unsent.value) {
        return;
    }
    // A turn the server is still carrying counts, whether or not this window can see it stream:
    // what is written now is for *that* turn. An edit or a retry names a parent of its own and is
    // a new version of a question, which is not something to slip into a running answer.
    if (s.live.value || unfinished(s)) {
        if (options.parentId === undefined) {
            steer(s, body, options.context);
        }
        return;
    }
    const parentId = options.parentId !== undefined ? options.parentId : (s.turns.value.at(-1)?.node.id ?? null);
    if (options.context) {
        s.context = options.context;
    }

    const userNodeId = crypto.randomUUID();
    const agentNodeId = crypto.randomUUID();

    // Rendered before the server has heard about it. The `accepted` event replaces this node with
    // the stored one a moment later; until then the person sees what they just typed, which is the
    // whole point of an optimistic write.
    putNode(s, {
        id: userNodeId,
        chatId: s.chatId,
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
        context: s.context,
        createdAt: new Date().toISOString()
    });
    linkNode(s, parentId, userNodeId);

    dispatch(s, {
        userNodeId,
        agentNodeId,
        parentId,
        text: body,
        ...(s.chat.value?.model ? { model: s.chat.value.model } : {}),
        context: s.context,
        writtenAt: new Date().toISOString()
    });
}

/**
 * Steering: a message for the turn that is running (the `steer` step).
 *
 * Drawn at once, under the conversation, and taken off again when the turn's row for it arrives.
 * The frame names what a new turn would need as well, because the turn can settle before the
 * server reads this; then it is the next prompt, under this id, following the answer on screen.
 * Offline there is no turn to steer and no queue that would reach it in time, so it is refused
 * out loud rather than kept.
 */
function steer(s: SessionState, body: string, next?: string[]): void {
    if (platform().core.reachability.value === "offline") {
        platform().ui.toast("Not sent", {
            kind: "error",
            description: "A message for a running turn needs the server. Try again once it is back."
        });
        return;
    }
    if (next) {
        s.context = next;
    }
    const id = crypto.randomUUID();
    s.steering.value = [...s.steering.value, { id, text: body }];
    socket().send({
        type: "agentSteer",
        chatId: s.chatId,
        id,
        parentId: s.turns.value.at(-1)?.node.id ?? null,
        text: body,
        ...(s.chat.value?.model ? { model: s.chat.value.model } : {}),
        context: s.context
    });
}

/**
 * Say it now, or write it down.
 *
 * The whole of the offline behaviour is this branch. Online it is what it always was. Offline the
 * frame is *not* handed to the socket — see {@link UnsentPrompt} for why the socket's own queue is
 * the wrong owner — and no {@link live} is started, because a spinner under a prompt that has not
 * been sent anywhere says the agent is thinking about it. It is not. Nobody has told it.
 */
function dispatch(s: SessionState, prompt: UnsentPrompt): void {
    if (platform().core.reachability.value === "offline") {
        s.unsent.value = prompt;
        writeUnsent(s.chatId, prompt);
        return;
    }
    s.live.value = {
        nodeId: prompt.agentNodeId,
        parentId: prompt.userNodeId,
        answer: "",
        thinking: "",
        steps: [],
        startedAt: Date.now()
    };
    socket().send({
        type: "agentSend",
        chatId: s.chatId,
        userNodeId: prompt.userNodeId,
        agentNodeId: prompt.agentNodeId,
        parentId: prompt.parentId,
        text: prompt.text,
        ...(prompt.model ? { model: prompt.model } : {}),
        context: prompt.context
    });
}

/**
 * The reconnection, which is the half the person is waiting for.
 *
 * Sent from here rather than left to the socket's queue so that a prompt written before a restart
 * goes the same way as one written a minute ago: there is one owner, and it is the one thing that
 * survives the window being closed.
 */
function drain(s: SessionState): void {
    const prompt = s.unsent.value;
    if (!prompt || platform().core.reachability.value !== "online") {
        return;
    }
    s.unsent.value = undefined;
    writeUnsent(s.chatId, undefined);
    dispatch(s, prompt);
}

/** Re-ask an existing prompt with new words: a sibling of the same parent. */
function editPrompt(s: SessionState, nodeId: string, text: string): void {
    const node = s.nodes.value.get(nodeId);
    if (!node || node.role !== "user") {
        return;
    }
    // The same parent, which is what makes this a *version* of the turn rather than a new one.
    sendPrompt(s, text, { parentId: node.parentId, context: node.context });
}

/** Ask the same thing again: a sibling carrying the same words. */
function retryPrompt(s: SessionState, nodeId: string): void {
    const node = s.nodes.value.get(nodeId);
    if (!node) {
        return;
    }
    // Retrying an answer means asking its question again, so the prompt above it is the subject.
    const prompt = node.role === "user" ? node : s.nodes.value.get(node.parentId ?? "");
    if (prompt?.role === "user") {
        sendPrompt(s, prompt.content, { parentId: prompt.parentId, context: prompt.context });
    }
}

/** Shows another version of a turn: one pointer bent locally, and persisted best-effort. */
function switchVersion(s: SessionState, nodeId: string, version: number): void {
    const node = s.nodes.value.get(nodeId);
    if (!node) {
        return;
    }
    const versions = childrenOf(s, node.parentId);
    const chosen = versions[version];
    if (!chosen || chosen.id === nodeId) {
        return;
    }
    linkNode(s, node.parentId, chosen.id);
    // Best-effort: the switch is a local truth the moment it is clicked, and a failed write means
    // the next reload opens on the other version — not that the click did nothing.
    void api
        .setActiveChatNode(s.chatId, { parentId: node.parentId, childId: chosen.id })
        .catch((error: unknown) => logger.warn("could not persist the active chat branch", error));
}

/** "New chat from here". Resolves to the new chat's container id. */
async function forkAt(s: SessionState, nodeId: string): Promise<string | undefined> {
    try {
        const forked = await api.forkChat(s.chatId, { atNodeId: nodeId });
        return forked.containerId;
    } catch (error) {
        report("Could not fork this chat", error);
        return undefined;
    }
}

/**
 * Stop.
 *
 * Guarded on the **turn**, not on the stream. It used to require a live turn, which is exactly
 * what a parked one does not have: a turn stopped on a question has given its worker back and
 * this window has thrown its live turn away, so pressing Stop while a question was on screen sent
 * nothing and did nothing — the one state a person most wants out of, because the alternative is
 * answering a question they did not want asked. The server settles a parked turn as `aborted` and
 * withdraws the question; nothing here needs to know which of the two cases it is in.
 */
function abortTurn(s: SessionState): void {
    if (s.live.value || unfinished(s)) {
        socket().send({ type: "agentAbort", chatId: s.chatId });
    }
}

/** "Answer now" — finish from what has been gathered. */
function finalizeTurn(s: SessionState): void {
    if (s.live.value) {
        socket().send({ type: "agentFinalize", chatId: s.chatId });
    }
}

/** Sets the chat's model, optimistically, rolled back if the server refuses. */
async function setChatModel(s: SessionState, model: string | null): Promise<void> {
    const previous = s.chat.value;
    if (previous) {
        s.chat.value = { ...previous, model };
    }
    try {
        s.chat.value = await api.updateChat(s.chatId, { model });
    } catch (error) {
        s.chat.value = previous;
        report("Could not change the model", error);
    }
}

/**
 * The mode is written to the chat rather than held here, because it is a fact about the
 * conversation and every window of it has to agree — including one that was open before the
 * change. Optimistic, like the model, and rolled back the same way.
 */
async function setChatMode(s: SessionState, mode: AgentMode | null): Promise<void> {
    const previous = s.chat.value;
    if (previous) {
        s.chat.value = { ...previous, mode, effectiveMode: mode ?? previous.effectiveMode };
    }
    try {
        s.chat.value = await api.updateChat(s.chatId, { mode });
    } catch (error) {
        s.chat.value = previous;
        report("Could not change the mode", error);
    }
}

/**
 * What happens to a message once it has settled and been written into a document: its markdown
 * tables become table containers, and the transcript is told what the page says now.
 *
 * Both halves of the turn, because a table pasted into a question is as much an import as one the
 * model wrote. Failure is swallowed by `importMessageTables` — the conversation is on screen
 * either way, and the editor's own importer picks up anything missed the next time the page is
 * opened.
 */
async function settleMessage(s: SessionState, node: ChatNode): Promise<void> {
    const parent = node.parentId ? s.nodes.value.get(node.parentId) : undefined;
    for (const message of [parent, node]) {
        if (message?.containerId) {
            await importMessageTables(message.containerId);
        }
    }
}

/**
 * One event of the running turn. Every window of the same user receives these, including windows
 * that did not start the turn — which is why an `accepted` event can arrive for a turn this
 * session knows nothing about, and is treated as a perfectly ordinary message to adopt.
 */
function handleEvent(s: SessionState, nodeId: string, event: AgentEvent): void {
    ensureLive(s, nodeId, event);
    switch (event.kind) {
        case "accepted":
            acceptPrompt(s, nodeId, event.node);
            break;
        case "thinking":
            if (s.live.value) {
                s.live.value = { ...s.live.value, thinking: s.live.value.thinking + event.delta };
            }
            break;
        case "delta":
            if (s.live.value) {
                s.live.value = { ...s.live.value, answer: s.live.value.answer + event.text };
            }
            break;
        case "tool": {
            const running = s.live.value;
            if (!running) {
                break;
            }
            closeRound(s, running, event.step);
            break;
        }
        case "summarised":
            // The conversation was compacted before this turn ran (ADR 0050). The chat carries the
            // summary, so the timeline can say what the answers are standing on.
            if (s.chat.value) {
                s.chat.value = { ...s.chat.value, summary: event.summary, summaryThrough: event.through };
            }
            break;
        case "parked":
            // The turn stopped on a question (ADR 0009). The node is authoritative and carries
            // everything the timeline needs, including the step that says what is being asked;
            // the live turn goes away because nothing is streaming any more. The composer stays
            // shut, because the node's own `awaiting` status is what `streaming` reads.
            placeNode(s, event.node);
            s.live.value = undefined;
            break;
        case "resumed":
            // The question was answered and the turn is moving again. The node comes back as
            // `running`, and the live turn with it — otherwise every event of the rounds that
            // follow has nothing to be applied to and the transcript stops at the question.
            placeNode(s, event.node);
            s.live.value = revive(s, event.node.id);
            break;
        case "done":
        case "error": {
            placeNode(s, event.node);
            s.live.value = undefined;
            if (event.kind === "error") {
                logger.warn("the agent turn failed", event.message);
            }
            // The answer is a page now (ADR 0009), and a model answers "compare these three" with
            // pipe syntax — which is an import format in this product, not a table. Converted here
            // rather than by every window that sees the answer: this is the one that asked, and two
            // of them rewriting the same range would make two tables and an unreadable merge.
            void settleMessage(s, event.node);
            break;
        }
    }
}

/** Stores a node of the running turn and makes it the active child of its parent. */
function placeNode(s: SessionState, node: ChatNode): void {
    putNode(s, node);
    linkNode(s, node.parentId, node.id);
}

/**
 * A prompt the server accepted for the turn answering as `nodeId`: placed in the tree, taken off the
 * steering list if it was a late steer, and given a live turn when none is running yet.
 */
function acceptPrompt(s: SessionState, nodeId: string, node: ChatNode): void {
    // Steering that arrived after its turn had settled, back as a prompt of its own.
    s.steering.value = s.steering.value.filter((entry) => entry.id !== node.id);
    placeNode(s, node);
    if (!s.live.value) {
        s.live.value = {
            nodeId,
            parentId: node.id,
            answer: "",
            thinking: "",
            steps: [],
            startedAt: Date.now()
        };
    }
}

/** Gives an event that carries a fragment a live turn to land in: revived, or caught up from a re-read. */
function ensureLive(s: SessionState, nodeId: string, event: AgentEvent): void {
    /*
     * Everything below that carries a *fragment* needs somewhere to put it, and there are two
     * ways to arrive here without one: a turn that parked and has been answered, and a window
     * that joined a turn already in flight. `resumed` covers the first properly; this covers the
     * second, and covers the first in the moment before its own event arrives.
     */
    if ((event.kind === "thinking" || event.kind === "delta" || event.kind === "tool") && !s.live.value) {
        s.live.value = revive(s, nodeId);
        if (!s.live.value) {
            // A turn on a node this window has never read: the frame is lost, the next ones need
            // not be.
            catchUp(s, nodeId);
        }
    }
}

/** A `tool` event: the step joins the rail, and the round's thinking and narration become rows. */
function closeRound(s: SessionState, running: LiveTurn, step: ChatStep): void {
    /*
     * A call is what ends a round, so it is what finishes the two rows the round was
     * still writing: the thinking block, and whatever the model said before deciding to
     * call something. Both are **appended**, in the order they happened — they were
     * prepended to the whole list once, which put the second round's reasoning above the
     * first round's search until the next stored node put it back.
     */
    const closed = [...running.steps];
    if (running.thinking.trim()) {
        closed.push({ kind: "thinking", text: running.thinking });
    }
    if (running.answer.trim()) {
        closed.push({ kind: "said", text: running.answer });
    }
    // The `running` step and the `done` step are the same call: matched on `callId` so the
    // row grows a result and a duration in place instead of appearing twice.
    if (step.kind === "steer") {
        // Read by the turn: it is a row of the rail now rather than a message waiting.
        s.steering.value = s.steering.value.filter((entry) => entry.id !== step.id);
    }
    s.live.value = {
        ...running,
        thinking: "",
        // The round's text has become a row, so the answer starts again from nothing: it
        // is only the answer if the turn ends without another call.
        answer: "",
        steps:
            step.kind === "tool"
                ? [...closed.filter((held) => held.kind !== "tool" || held.callId !== step.callId), step]
                : [...closed, step]
    };
}

/**
 * The turn stops waiting, before the server has said so.
 *
 * Optimism of exactly the kind `send` uses, and for the same reason: the person has just clicked
 * an answer, and until the `resumed` frame arrives the transcript says "Waiting for you to
 * answer" directly underneath the answer they gave. The frame follows within a moment and is
 * authoritative — including when it does not follow at all, because the turn was stopped while
 * it was parked, in which case the settled node arrives instead and says `aborted`.
 */
function markResuming(s: SessionState): void {
    const last = s.turns.value.at(-1)?.node;
    if (!last || last.status !== "awaiting") {
        return;
    }
    putNode(s, { ...last, status: "running" });
    s.live.value ??= revive(s, last.id);
}

/** The `agent` channel, opened on first use so that a session built before `activate` still works. */
function socket(): PlatformChannel {
    channel ??= platform().core.channel("agent");
    return channel;
}

// --- the socket ------------------------------------------------------------------------------------

/**
 * Turns as they happen, over the platform's `agent` channel (ADR 0052).
 *
 * The channel is declared in this plugin's manifest and handed over by the shell, which owns the one
 * socket the page has. Approvals ride the same channel and are **not** read here: they are the
 * platform's (`client/src/state/approvals.ts`), because a workflow raises one with no conversation
 * anywhere near it.
 */
export function listenForTurns(ctx: PluginContext): () => void {
    channel = ctx.core.channel("agent");
    const stopChannel = channel.on((message) => {
        if (message.type !== "agentEvent") {
            return;
        }
        // Only for chats somebody is looking at: a turn started in another window of the same account
        // streams to this one too, and adopting it into a session nobody has open would build a
        // transcript in memory that no view will ever read.
        sessions
            .get(message.chatId as string)
            ?.handle(message.nodeId as string, message.event as unknown as AgentEvent);
    });
    // The socket has no replay (`ws/agent.ts`): whatever a turn did while it was down — its end most
    // of all — is only in the transcript, so every conversation held here reads it again.
    const stopReconnect = ctx.events.on("shell.reconnected", () => {
        for (const session of sessions.values()) {
            void session.refresh();
        }
    });
    return () => {
        stopChannel();
        stopReconnect();
    };
}
