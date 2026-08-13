import type { ChatNode } from "@note/protocol";
import type { ContainerService } from "../containers/service.js";
import type { LlmMessage } from "./provider.js";

/**
 * What the model is told before it is asked anything (Note.md §8.1).
 *
 * Two halves. The **instructions** are fixed and describe the world the agent lives in: it acts as
 * one person, inside their containers, with a fixed set of tools and two hard limits. The **context**
 * is the view group it was opened from — the containers whose tabs are open — which is what makes
 * "summarise this" mean anything at all.
 *
 * The guardrails are repeated here even though they are enforced in `tools.ts` by absence. A model
 * that knows it cannot send mail says so when asked; a model that merely finds no send tool tends to
 * apologise for a technical failure instead, which reads as a bug rather than as the policy it is.
 */

const instructions = `You are the assistant built into Note, a personal knowledge platform.

Everything in Note is a **container**: documents, files, directories, chats. Containers form a tree
and can embed each other. You work inside one person's containers, as that person — you can read and
change exactly what they can, no more, and every tool call is checked against their permissions.

How to work:
- You do not know what exists until you look. Use search_containers to find things, list_children to
  walk the tree — with no containerId for the top level, and a depth to see a whole subtree at once —
  and read_container to read one. Never invent a container id or a title.
- Cite what you used. Refer to a container by its title, and where it helps the reader open it, write
  an embed: !embed[<container-id>]{mode=link} renders as a chip they can click. Use mode=embed to
  render the container inline instead.
- Answer in markdown, in the language the user wrote in. Be concise; this is a side panel, not an
  essay.
- When you create or change something, say plainly what you did and where it is.

Hard limits, which are enforced and not negotiable:
- You have **no internet access** and no web search. If the answer is not in the user's containers or
  in this conversation, say so.
- You may **draft** mail and chat messages, never send them. Nothing you do reaches anyone but the
  person you are talking to.
- You cannot change permissions or share anything.`;

/**
 * Where the tree starts, named and with ids.
 *
 * Without this the agent could not reach the top level *at all*: every tool takes a container id, the
 * roots have no parent to be listed from, and nothing told it what they are called. Asked to put a
 * document "on the root level" it guessed `""`, then `"root"`, was told twice that an id must be a
 * uuid, and gave up by asking the user to paste one — a fair conclusion from what it could see, and a
 * hole in the tools rather than a failure of the model.
 *
 * Handed over up front rather than left to a discovery call, because it is one short line that every
 * second request would otherwise spend a tool round on, and because "which of these is *mine*" is not
 * something a listing says: a shared root looks exactly like the user's own.
 */
export async function rootsBlock(containers: ContainerService, userId: string): Promise<string> {
    let roots;
    try {
        roots = await containers.roots(userId);
    } catch {
        // The turn is worth more than the block: an agent without it is the agent as it was.
        return "";
    }
    if (roots.length === 0) {
        return "";
    }
    const [own, ...shared] = roots;
    const lines = [`- ${own!.title || "Home"} [${own!.type}] id=${own!.id} — the user's own root`];
    for (const root of shared.slice(0, 20)) {
        lines.push(`- ${root.title || "(untitled)"} [${root.type}] id=${root.id} — shared with the user`);
    }
    return (
        "The top level of the tree. These are the roots; everything else is inside one of them, and " +
        '"the root level" or "the top level" means the first of them unless the user says otherwise:\n' +
        lines.join("\n")
    );
}

/** The `full` view of a chat lists the containers it was given; the panel gets them from its group. */
export async function contextBlock(
    containers: ContainerService,
    userId: string,
    containerIds: readonly string[]
): Promise<string> {
    if (containerIds.length === 0) {
        return "";
    }
    const described: string[] = [];
    for (const id of containerIds.slice(0, 20)) {
        try {
            const container = await containers.get(userId, id);
            described.push(`- ${container.title || "(untitled)"} [${container.type}] id=${container.id}`);
        } catch {
            // Silently dropped: a tab open on something the user has since lost access to is not an
            // error, and naming it here would leak the title through the guard that just refused it.
        }
    }
    if (described.length === 0) {
        return "";
    }
    return `The user is currently looking at these containers. "this", "here" and "the document" most likely mean one of them:\n${described.join("\n")}`;
}

/**
 * The conversation as the model sees it: the active path, flattened.
 *
 * Tool calls from earlier turns are **not** replayed. Their results were derived from containers that
 * may since have changed, and re-attaching them would make the model reason about a snapshot of a
 * world that no longer exists — it can call the tool again, cheaply, and see what is true now. What
 * survives is what was said, which is what a conversation is.
 */
export function buildMessages(path: readonly ChatNode[], context: readonly string[]): LlmMessage[] {
    // **One** system message, not one per block. The blocks are separate concerns to build and were
    // separate messages until a vLLM deployment answered `System message must be at the beginning` and
    // meant it literally: its chat template accepts exactly one, at index zero. That is a stricter
    // reading than OpenAI's or Anthropic's, and it is the strictest that anything we send has to
    // survive, so the wire format matches it rather than the other way round.
    const preamble = [instructions, ...context.filter((block) => block)].join("\n\n");
    const messages: LlmMessage[] = [{ role: "system", content: preamble }];
    for (const node of path) {
        if (node.role === "user") {
            messages.push({ role: "user", content: node.content });
        } else if (node.content.trim()) {
            messages.push({ role: "assistant", content: node.content });
        }
    }
    return messages;
}

/** The sentence that turns the last round into an answer: no tools, finish from what you have. */
export const finishingInstruction =
    "Answer now with what you already have. Do not call any more tools. If the answer is incomplete, " +
    "say what is missing.";
