import { bound, logger, platform } from "./context.js";
import { api, report } from "./chat-api.js";
import { chatSession, knownSession } from "./state.js";
import type { ChatSummary } from "@note/protocol";
import { computed, nextTick, ref, type ComputedRef, type Ref } from "vue";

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
 *
 * Its own module because it is about the shell's layout rather than about a conversation: it reads
 * the sessions in `state.ts` and makes new ones, and nothing there needs to know a tab exists.
 */

/** The person's recent chats, for the agent's list; refreshed by {@link refreshRecentChats}. */
export const recentChats: Ref<ChatSummary[]> = ref([]);

/** Re-reads {@link recentChats}; a failure leaves the list as it was. */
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
 * The agent's tab, through the platform (ADR 0052).
 *
 * `VIEW` is this plugin's own view — the draft, the conversation that has not started — and the tab
 * holding it is the agent's tab whether or not there is a container in it yet. That is the whole of
 * what used to be `layout.kind === "chat"`, and it is the shell's to store, find, activate and put a
 * container into, because it is the shell's layout.
 *
 * `placement: "column"` is a request rather than an instruction: the shell decides whether the window
 * can afford a pane of its own beside everything that is open, and gives a tab in the pane already
 * there when it cannot. Those numbers moved with it — they are about how wide a pane may get, which
 * is not a thing a bundle can know.
 */
const VIEW = "chat";

const agentTab = (): ComputedRef<{ tabId: string; containerId: string | null; visible: boolean } | undefined> =>
    platform().ui.views.tab(VIEW) as ComputedRef<
        { tabId: string; containerId: string | null; visible: boolean } | undefined
    >;

/**
 * The agent on screen with **nothing in it** — nothing said yet, waiting for a first question.
 *
 * This, and not merely "open", is when the floating button has nothing left to offer: the door is
 * open and the room behind it is empty. With a conversation on screen the button still means
 * something — *ask something else* — and hiding it there left the one place where a new chat is the
 * obvious next thing to want as the one place with no button for it.
 *
 * Empty is emptiness, not the absence of a container: a chat with no messages and a draft with no
 * chat are the same screen (`ChatView` draws one template for both), so they answer the same here.
 * A session nobody has opened yet is not called empty — it is unknown, and the button showing for a
 * moment longer is the cheaper mistake.
 */
export const agentBlank: ComputedRef<boolean> = computed(() => {
    const open = bound() ? agentTab().value : undefined;
    if (!open || !open.visible) {
        return false;
    }
    if (!open.containerId) {
        return true;
    }
    const session = knownSession(open.containerId);
    return session !== undefined && !session.loading.value && session.turns.value.length === 0;
});

/**
 * What the corner button means right now.
 *
 * Over a finished conversation it is not "the agent" — you are in it — it is *ask something else*.
 * The word on the tooltip has to say which, or the button is a shrug.
 */
export const agentButtonLabel: ComputedRef<string> = computed(() =>
    bound() && agentTab().value?.visible ? "New chat" : "Agent"
);

/**
 * Opens the agent, and what that means is **a new conversation**.
 *
 * It used to mean "where you were last": the id of the last chat was kept in local storage and the
 * button went back to it, on the argument that returning to a half-finished conversation is what
 * somebody pressing it usually wants. Reported on 2026-08-29 as the opposite — "the agent button
 * should always open a new agent chat, not just the last one where I did stuff". It is the right
 * report. A button in the corner of every screen is how a question gets asked, and a question is
 * nearly always a *new* one; going back to a conversation is a thing you do by name, from the recent
 * list or the sidebar, because you know which one you mean. The door led to the room you left rather
 * than to a fresh one, and the way back to the fresh one was a second button inside it.
 *
 * A draft costs nothing — no container is made until something is said — so this is cheap however
 * often it is pressed, and nothing is destroyed by it: the conversation it replaces in the tab is a
 * container, one row in the sidebar and one entry in the recent list away.
 *
 * The exception is the agent already on screen with nothing in it. There is no newer chat than an
 * empty one, so that is a request to put the cursor in the box.
 */
export async function openAgent(): Promise<void> {
    const open = agentTab().value;
    if (open?.visible && agentBlank.value) {
        await askAgain();
        return;
    }
    if (open) {
        // In the group already, in front or behind: it becomes a draft and comes forward.
        await newChat();
        return;
    }
    await platform().ui.views.open(VIEW, { placement: "column" });
    // Said even for a tab that has just been made. The view is mounted in a shadow root of its own
    // now (ADR 0052), so "was I on screen when I was created" is a question with a less certain
    // answer than it used to have — and "put the cursor in the box" is what opening the agent means
    // however it got there.
    await askAgain();
}

/** Puts a conversation in the agent's tab, making that tab if the group has not got one. */
async function openChatTab(containerId: string): Promise<void> {
    // The column is asked for only when there is no tab to bring forward; an open one stays put.
    await platform().ui.views.open(VIEW, { placement: "column", containerId });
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
    const views = platform().ui.views;
    if (agentTab().value) {
        views.setContainer(VIEW, null);
        await views.open(VIEW);
        await askAgain();
        return;
    }
    await views.open(VIEW, { placement: "column" });
    await askAgain();
}

/**
 * Makes a chat container. The one place a conversation comes into existence.
 *
 * The session is seeded from the response rather than fetched: a brand-new chat has nothing to load,
 * and a round trip here would leave whoever is about to send the first message looking at a blank.
 */
async function createChat(): Promise<string | undefined> {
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
export async function startDraftChat(): Promise<string | undefined> {
    draftChatPending.value = true;
    try {
        const containerId = await createChat();
        if (containerId) {
            // The same tab, now showing the conversation it just made. Not an open and not a close:
            // the draft *became* the chat, and the tab strip should not blink.
            platform().ui.views.setContainer(VIEW, containerId);
        }
        return containerId;
    } finally {
        draftChatPending.value = false;
    }
}
