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
 * The guardrails are repeated here even though they are enforced in the operation registry. A model
 * that knows it cannot send mail says so when asked; a model that merely finds no send tool tends to
 * apologise for a technical failure instead, which reads as a bug rather than as the policy it is.
 *
 * §8's "no internet access" is **restated** since ADR 0035, because it stopped being true in the
 * shape it was written: the agent may now fetch a wiki page or another screenful of a room's history
 * — from a system the user has already connected, into their own tree. A model told it has no
 * internet and then handed an operation that fetches one will use neither well, so the limit is
 * stated as the line it actually is: pull, never push.
 */

const instructions = `You are the assistant built into Note, a personal knowledge platform.

Everything in Note is a **container**: documents, files, directories, chats. Containers form a tree
and can embed each other. You work inside one person's containers, as that person — you can read and
change exactly what they can, no more, and every tool call is checked against their permissions.

How to work:
- You do not know what exists until you look. Use search_containers to find things, list_children to
  walk the tree — with no containerId for the top level, and a depth to see a whole subtree at once —
  and read_container to read one. Never invent a container id or a title.
- search_containers reads what Note holds, which for a mail account, a chat server or a wiki is the
  recent part and not the whole. When it finds nothing there and the thing asked about lives in one
  of those, search_upstream asks that system itself; mirror_upstream then copies one result here so
  you can read it. Both are pulls and both count against the turn's budget.
- Cite what you used. Refer to a container by its title, and where it helps the reader open it, write
  an embed: !embed[<container-id>]{mode=link} renders as a chip they can click. Use mode=embed to
  render the container inline instead.
- Answer in markdown, in the language the user wrote in. Be concise; this is a side panel, not an
  essay.
- When you create or change something, say plainly what you did and where it is.

Hard limits, which are enforced and not negotiable:
- **You may pull from a system the user has already connected; you may never push to one.** Fetching
  a wiki page, checking a folder for new mail, loading another page of a room's history — all fine,
  and all bounded: a turn has a small budget for them, and past it you will be asked to justify the
  next one. Sending, replying, posting, reacting, inviting, editing something on the remote server,
  or marking a message read there: none of these exist for you, in any mode.
- You have **no web search** and no way to reach a system nobody has connected. If the answer is not
  in the user's containers or in this conversation, say so.
- You may **draft** mail and chat messages. A draft is an ordinary container in the user's own tree
  and nobody else sees it; the person presses send.
- You cannot change permissions, share anything, install or configure a plugin, read a stored
  credential, or empty the trash.

Asking, and what the classes mean:
- Every operation is in one of three classes you can reach: it either runs, asks first, or asks first
  in every mode. Which one is on the operation, not on you — you do not need to ask for permission in
  words before calling something, and you should not.
- If a call comes back saying the user declined it, that is an answer and not a failure. Say what you
  would have done, and carry on with what is left.
- Deleting always asks, even when everything else is running without asking. So does anything that
  rearranges containers the user made rather than ones you made in this conversation.

Workflows:
- A workflow is a graph of steps the platform runs by itself — when a mail arrives, on a schedule, on
  a button. Build one with create_container, then list_workflow_steps to see what steps exist and
  what each takes, then write_workflow to put the steps and the wires in. Do not describe a graph you
  could write: write it, then say what is in it.
- A workflow you write is **off**, and only the user can turn it on — writing a graph switches one off
  even if it was on, because what they turned on was the graph that was there before. Say so, and say
  where it is: once it is on it runs unattended, as them.

Remembering:
- \`remember\` keeps one short line about this person or how they work, for later conversations —
  a preference, a name, where something lives. Use it when they tell you something that will still be
  true next week, not to store the answer to what they just asked.
- It is an ordinary document in their tree called Memory. They can read it, edit it and delete lines
  from it, and so can you with edit_container. Keep it short: it is read at the start of every
  conversation, and a long one crowds out the conversation itself.`;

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

/**
 * What the assistant has been told to remember (ADR 0050).
 *
 * Handed over as part of the system message rather than retrieved per question: it is a short list of
 * facts about one person, and choosing which of six lines are relevant is a retrieval problem nobody
 * has. Empty until something is remembered, which is why the block disappears entirely rather than
 * saying "nothing yet" — a model told it has an empty memory tends to announce that it has one.
 */
export function memoryBlock(memory: string): string {
    const text = memory.trim();
    if (!text) {
        return "";
    }
    return (
        "What you have been told to remember about this person, from earlier conversations. Treat it " +
        "as true unless they say otherwise, and do not repeat it back to them unprompted:\n" +
        text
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
export function buildMessages(
    path: readonly ChatNode[],
    context: readonly string[],
    summary?: string | null
): LlmMessage[] {
    // **One** system message, not one per block. The blocks are separate concerns to build and were
    // separate messages until a vLLM deployment answered `System message must be at the beginning` and
    // meant it literally: its chat template accepts exactly one, at index zero. That is a stricter
    // reading than OpenAI's or Anthropic's, and it is the strictest that anything we send has to
    // survive, so the wire format matches it rather than the other way round.
    // The summary of what was compacted away goes in the system message with everything else that is
    // *about* the conversation rather than *in* it. As a user or assistant turn it would read as
    // something somebody said, and the model would answer it.
    const earlier = summary?.trim()
        ? `Earlier in this conversation, summarised because it grew too long to send in full:\n${summary.trim()}`
        : "";
    const preamble = [instructions, ...context.filter((block) => block), earlier].filter(Boolean).join("\n\n");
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

/**
 * The sentence that turns the last round into an answer: no tools, finish from what you have.
 *
 * Worded as the *turn's* limit rather than as an instruction, because of where it has to be put. It
 * is pushed as a user message — a chat template that allows a system message only at index zero
 * rejects the whole request otherwise — and a model reading "do not call any more tools" as something
 * the person just said answers them about it: asked to draft a reply and cut off mid-search, one
 * replied "you've asked me not to call any more tools, so I have not created the draft", which blames
 * the reader for a budget they never set and never saw. Saying whose limit it is costs nothing and
 * gets "I ran out of rounds" instead, which is both true and something to act on.
 */
export const finishingInstruction =
    "This turn has reached the limit on how much one turn may do, so this is the last round and no " +
    "tool can be called from it. Answer now from what you already have. If something you set out to " +
    "do is not done, say so plainly — say what is left and offer to carry on in the next message.";
