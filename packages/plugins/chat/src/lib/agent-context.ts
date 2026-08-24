import { platform } from "./context.js";

/**
 * What the agent is shown: the containers the active view group has open (Note.md §8.1).
 *
 * Read at send time rather than held, because tabs open and close between turns and the context of a
 * question is what was on screen when it was asked. It lives here rather than in `ChatView` because
 * two surfaces ask the same question — a chat in a tab, and the draft that has no container yet.
 *
 * The tabs are the shell's, so the list comes from `ctx.ui.openContainers` (ADR 0052). All this adds
 * is the filter: a chat asking about *itself* is a loop with nothing in it.
 */
export function agentContext(options: { without?: string } = {}): string[] {
    return platform()
        .ui.openContainers()
        .filter((id) => id !== options.without);
}
