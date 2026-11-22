/**
 * Naming a conversation from its first exchange: the request for a title, and the tidying of what
 * comes back. A module of its own because it is a side errand off the turn's path — one model call
 * after the first answer settles — and shares nothing with the loop but the provider.
 */

import type { LlmMessage, LlmResponseFormat } from "../provider.js";
import type { RuntimeDeps, TurnState } from "../runtime.js";

/** How long a title may take before the chat keeps its provisional one. */
const titleTimeoutMs = 30_000;
/** Longer than a title is ever meant to be; a model that writes a sentence is clipped to this. */
const titleMaxChars = 80;
/** How much of the first answer goes into the request: enough to know what it was about. */
const titleAnswerChars = 2000;

/** The system message that asks for a conversation's name, from its first exchange. */
const titleInstruction =
    "Name this conversation for a list of conversations. The user message holds the " +
    "person's first message, followed by the assistant's reply between <reply> tags. " +
    "Answer with a title of two to six words saying what the conversation is about — " +
    "not a sentence, not a question, no quotes, no closing punctuation, no emoji. Use " +
    "the language the person wrote in, and keep names and terms they used.";

/** The shape a title is asked for in: one string, and nothing around it. */
const titleFormat: LlmResponseFormat = {
    name: "chat_title",
    schema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
        additionalProperties: false
    }
};

/**
 * A model's title, tidied: one line, no quotes or `Title:` around it, no closing full stop. Models
 * add all three now and then however plainly they are asked not to.
 */
export function cleanTitle(raw: string): string {
    const line =
        raw
            .split("\n")
            .map((part) => part.trim())
            .find((part) => part.length > 0) ?? "";
    const bare = line
        .replace(/^(title|titel)\s*:\s*/i, "")
        .replace(/^[*_#"'“”‘’„«»`]+|[*_"'“”‘’„«»`]+$/g, "")
        .replace(/[.。]+$/, "")
        .replace(/\s+/g, " ")
        .trim();
    return bare.length > titleMaxChars ? `${bare.slice(0, titleMaxChars - 1).trimEnd()}…` : bare;
}

/**
 * Names the conversation from its first exchange, the way claude.ai and ChatGPT do.
 *
 * Until now the name was the first line of the first prompt, clipped — free, and there before the
 * answer started, which is why it is still the name *while* the first answer is written. But a
 * first line is how somebody opens a question, not what the conversation is about: "hey, quick
 * one", "can you look at this", a pasted error. So once the first answer has settled, the model
 * that can read both halves is asked for a few words, and they replace the provisional name — only
 * if it still is the provisional one (`ChatService.firstExchange`, `ChatService.retitle`, agent/chats.ts).
 *
 * Best effort and off the turn's path: the caller does not wait, and a model that fails, times out
 * or says nothing leaves the provisional name where it was.
 */
export async function nameConversation(
    deps: Pick<RuntimeDeps, "chats" | "provider" | "log" | "titleModel">,
    state: TurnState
): Promise<void> {
    const exchange = await deps.chats.firstExchange(state.chatId, state.userNodeId);
    if (!exchange) {
        return;
    }
    const answer = state.answer.trim();
    const messages: LlmMessage[] = [
        { role: "system", content: titleInstruction },
        {
            role: "user",
            content:
                answer === ""
                    ? exchange.prompt
                    : `${exchange.prompt}\n\n<reply>\n${answer.slice(0, titleAnswerChars)}\n</reply>`
        }
    ];

    let raw = "";
    for await (const event of deps.provider.stream({
        model: deps.titleModel || state.model,
        messages,
        tools: [],
        // Structured, so the answer is the title and not "Sure! Here is a title: …" around it.
        responseFormat: titleFormat,
        signal: AbortSignal.timeout(titleTimeoutMs)
    })) {
        if (event.type === "text") {
            raw += event.delta;
        }
    }

    let said = raw;
    try {
        const parsed = JSON.parse(raw) as { title?: unknown };
        if (typeof parsed.title === "string") {
            said = parsed.title;
        }
    } catch {
        // A provider that ignored the format answered in prose, which is still a title to tidy.
    }
    const title = cleanTitle(said);
    if (title === "" || title === exchange.title) {
        return;
    }
    if (await deps.chats.retitle(state.chatId, exchange.title, title)) {
        deps.log.debug({ chatId: state.chatId }, "named a conversation from its first exchange");
    }
}
