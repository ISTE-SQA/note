import ChatContainerView from "./views/ChatContainerView.vue";
import DraftChat from "./views/DraftChat.vue";
import { bindChat } from "./lib/context.js";
import { ensureAgentModelsLoaded } from "./lib/agent-models.js";
import { agentBlank, agentButtonLabel, openAgent } from "./lib/agent-tab.js";
import { listenForTurns } from "./lib/state.js";
import { listenForApprovals } from "./lib/approvals.js";
import "./style.css";
import { manifest } from "../manifest.js";
import type { ContainerTypeImpl, NotePlugin, PluginContext } from "@note/plugin-api";
import type { Component } from "vue";

/**
 * The agent's chat (Note.md §8.1, ADR 0052).
 *
 * `manifest.ts` says why the type stays the platform's and the view does not. What is worth saying
 * here is what `activate` puts on screen, because two of the three things are the reason this plugin
 * could not have existed a day ago:
 *
 *  - **the corner button**, which is the door to a conversation and has floated over the bottom right
 *    of the panes since §8.1 grew up. It was the last thing only the shell could draw.
 *  - **the double-tap Shift binding**, registered like any other plugin command. The shell still
 *    captures global keys first (§2.4.4); this is one of its own.
 *  - **the socket**, over the `agent` channel this plugin declared, which is how a turn appears a
 *    word at a time instead of all at once when it finishes.
 */
const chat: ContainerTypeImpl = {
    type: "chat",

    /**
     * One component for `full` and `embed` alike. In an embed it is the transcript with no composer:
     * a conversation quoted inside somebody's document is something you are *reading*, and the mode
     * is what says so (`ChatContainerView`).
     */
    render(): Component {
        return ChatContainerView;
    },

    /**
     * A container dropped into a conversation becomes a **reference in the composer**, not an embed in
     * the transcript (ADR 0012): what you are doing is asking about it, and a rendered copy of a
     * document inside a narrow column would bury the question. The pane reads this to decide that its
     * middle belongs to the chat rather than to a new tab.
     */
    acceptsEmbeds: true

    /**
     * No `toText`. A chat's transcript is rows in the platform's database — it answers
     * `GET /containers/:id/text` from them, with no browser (ADR 0036, ADR 0009) — which is the same
     * reason the type is not declared here.
     */
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [chat],

    /**
     * The conversation that has not started yet.
     *
     * A tab is opened and the *first message* is what creates the chat container, so between those
     * two moments there is a surface with nothing behind it — which is exactly what a plugin view is
     * for (ADR 0052). The tab keeps its identity across the change: `startDraftChat` puts the new
     * container into this same tab rather than opening a second one.
     */
    views: { chat: { component: DraftChat, title: "New chat", icon: "sparkles", acceptsEmbeds: true } },

    activate(ctx: PluginContext): void {
        bindChat(ctx);
        void ensureAgentModelsLoaded();
        listenForTurns(ctx);
        // Approvals that name a chat are drawn in it (ADR 0035). The shell keeps the ones that do not.
        listenForApprovals(ctx);

        ctx.ui.corner({
            id: "agent",
            icon: "sparkles",
            // A door cannot lead where you already are: over a blank conversation the button is
            // hidden, and over a finished one it means the next thing there is to want.
            label: agentButtonLabel,
            hidden: agentBlank,
            onSelect: () => void openAgent()
        });

        /**
         * `Alt+A`, and it used to be a double-tap of Shift (§6.1).
         *
         * That tap is the shell's now: it opens the search palette, which is the action IntelliJ
         * puts it on and the one a person reaches for twenty times an hour. A plugin cannot argue —
         * shell bindings are matched first (`lib/keybindings.ts`), so leaving the old chord here
         * would have left a registration that never fires and a settings row that lies about it.
         *
         * `Alt` because a browser claims nothing on it, which is the same reason the shell's own
         * `Alt+T`/`Alt+B`/`Alt+N`/`Alt+W` live there; `A` for the agent. The corner button is
         * unchanged and is still the door the spec describes.
         */
        ctx.commands.register({
            id: "chat.open",
            label: "Agent",
            icon: "sparkles",
            keys: ["Alt+A"],
            run: () => void openAgent()
        });
    }
};

export default plugin;
