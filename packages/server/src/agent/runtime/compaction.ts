/**
 * Compaction (ADR 0050): the conversation as a turn sends it, with the older half summarised once it
 * is longer than it is worth sending. A module of its own because it is one decision and one model
 * call made before the loop starts, and nothing in the loop depends on how it was made.
 */

import type { ChatNode } from "@note/protocol";
import { authorNames, authorsOf } from "../authors.js";
import type { LlmMessage } from "../provider.js";
import type { RuntimeDeps, TurnControl, TurnSink, TurnState } from "../runtime.js";

/**
 * How much conversation is worth sending before it is worth summarising, in **characters**.
 *
 * Characters rather than tokens, deliberately (ADR 0050). LiteLLM fronts several deployments and
 * there is no tokenizer that is right for all of them; a wrong count is worse than a rough one, and
 * this is a threshold for "long enough to be worth compacting" rather than an attempt to fill a
 * context window exactly. Roughly 25k characters is 6k tokens, which every deployment behind the
 * gateway has room for several times over — the point is to stop growth, not to run close to a limit.
 */
const compactionBudget = 25_000;

/** How many messages at the end are always kept verbatim: two exchanges and the prompt in hand. */
const keepVerbatim = 5;

/**
 * The conversation as it will be sent: everything since the last summary, and a new summary when
 * that is more than it is worth sending (ADR 0050).
 *
 * Compaction happens **here**, in the turn that would otherwise be too big, rather than on a timer
 * or in a background job. It is one model call, it is paid once per threshold crossing rather than
 * per turn, and the alternative — a provider answering 400 about tokens — is an error the person
 * did not cause and cannot act on.
 *
 * A summary that cannot be produced is not a turn that fails: the conversation is sent as it is,
 * and whatever the provider makes of it is a better outcome than refusing to answer at all.
 */
export async function conversationToSend(
    deps: Pick<RuntimeDeps, "chats" | "provider" | "log" | "db">,
    state: TurnState,
    control: TurnControl,
    emit: TurnSink
): Promise<{ path: ChatNode[]; summary: string | null }> {
    const full = await deps.chats.activePath(state.chatId);
    const chat = await deps.chats.ensure(state.userId, state.chatId);

    const covered = chat.summaryThrough ? full.findIndex((node) => node.id === chat.summaryThrough) : -1;
    // A summary whose node is no longer on the path belongs to a branch the conversation has been
    // switched away from. It describes messages that are not being sent, so it is not sent either.
    const stale = Boolean(chat.summaryThrough) && covered < 0;
    const summary = stale ? null : chat.summary;
    const path = stale ? full : full.slice(covered + 1);

    const size = (nodes: readonly ChatNode[]): number => nodes.reduce((total, node) => total + node.content.length, 0);
    if (size(path) + (summary?.length ?? 0) <= compactionBudget || path.length <= keepVerbatim) {
        return { path, summary };
    }

    const head = path.slice(0, path.length - keepVerbatim);
    try {
        const written = await summarise(deps, state, control, summary, head);
        if (written) {
            const through = head.at(-1)!.id;
            await deps.chats.setSummary(state.chatId, written, through);
            emit({ kind: "summarised", summary: written, through });
            deps.log.info(
                { chatId: state.chatId, messages: head.length },
                "summarised the older half of a conversation"
            );
            return { path: path.slice(path.length - keepVerbatim), summary: written };
        }
    } catch (error) {
        deps.log.warn({ err: error, chatId: state.chatId }, "could not summarise the conversation");
    }
    return { path, summary };
}

/**
 * One model call, no tools: the older messages and any previous summary, in a paragraph.
 *
 * **Each message is labelled with who wrote it** (security review 2026-12-14 M13). The summary belongs
 * to the chat, and a shared chat's next turn may be somebody else's: written with every prompt as
 * "User", it turned one person's request into "the user wants…" for whoever prompted next.
 */
async function summarise(
    deps: Pick<RuntimeDeps, "provider" | "db">,
    state: TurnState,
    control: TurnControl,
    previous: string | null,
    head: readonly ChatNode[]
): Promise<string> {
    const names = await authorNames(deps.db, authorsOf(head));
    const speaker = (node: ChatNode): string =>
        node.role !== "user" ? "Assistant" : node.authorId ? (names.get(node.authorId) ?? "Someone") : "User";
    const transcript = head.map((node) => `${speaker(node)}: ${node.content}`).join("\n\n");
    const messages: LlmMessage[] = [
        {
            role: "system",
            content:
                "Summarise this conversation so that it can be continued without the original " +
                "messages. Keep what was decided, what the user is trying to do, the containers " +
                "and names that came up, and anything they said about how they want things done. " +
                "Each message is labelled with who wrote it; when more than one person took part, " +
                "say who asked for what, by name. " +
                "Drop pleasantries and anything already superseded. At most 250 words, plain " +
                "prose, no preamble."
        },
        {
            role: "user",
            content: previous ? `Summary so far:\n${previous}\n\nWhat has happened since:\n${transcript}` : transcript
        }
    ];

    let text = "";
    for await (const event of deps.provider.stream({
        model: state.model,
        messages,
        tools: [],
        signal: control.signal
    })) {
        if (event.type === "text") {
            text += event.delta;
        }
    }
    return text.trim();
}
