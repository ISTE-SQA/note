/**
 * What a person does to a message that is already in a room: reacts to it, presses something an app
 * drew in it, or rewrites it. Each is checked against the mirrored container, sent upstream, and read
 * back at once.
 *
 * A module of its own because the three are one family — called on a **message**, so the platform has
 * already checked that this person may edit it — and the service entry only routes them here.
 */
import { configOf, configText, type Container, type PluginRpcEnvelope } from "@note/protocol";
import { findAction, readBlocks, type UiAnswer } from "../src/lib/uikit.js";
import type { formHandlers } from "./forms.js";
import type { ServiceContext } from "./service-context.js";

/** The part of the form handlers a press needs: a form an app opened, kept as a draft. */
type FormsForPress = Pick<ReturnType<typeof formHandlers>, "draftForPress">;

/**
 * Adds or removes this account's reaction, from the message it is called on.
 *
 * A reaction is a write to somebody else's system like any other, so it goes the same way a
 * message does: through the platform, which checks that this user may edit the container,
 * and never from the browser (D4).
 */
export async function react(ctx: ServiceContext, envelope: PluginRpcEnvelope): Promise<{ reacted: boolean }> {
    const payload = (envelope.payload ?? {}) as { emoji?: string; on?: boolean };
    const message = await ctx.client.getContainer(envelope.containerId);
    if (message.type !== "rocketchat-message") {
        throw new Error("react must be called on a message");
    }
    const messageId = configText(message, "messageId");
    const emoji = payload.emoji ?? "";
    if (!messageId || !emoji) {
        throw new Error("A reaction needs a message and an emoji");
    }
    const server = await ctx.serverOf(message.id);
    const source = await ctx.connect(server);
    try {
        await source.react(messageId, emoji, payload.on !== false);
    } finally {
        await source.close();
    }
    const room = message.parentId ? await ctx.client.getContainer(message.parentId) : undefined;
    if (room) {
        await ctx.echo(server.id, room);
    }
    return { reacted: true };
}

/**
 * Presses a button, or picks from a menu, that an app drew in the message it is called on — a
 * vote in a poll (ADR 0230).
 *
 * Called on the **message**, so the platform checks this person may edit it, as for `react`.
 * The press is then checked against the blocks this mirror **stored** (`findAction`): what is
 * pressed is something that was shown, and the app RocketChat is told about is the one those
 * blocks name, never one the browser supplied.
 *
 * Not deferrable, deliberately: a vote cast three days late, against a poll that may have
 * closed, is not the act somebody performed. Offline, it fails and says so.
 *
 * Answers with what the app wanted: nothing more (`done`, and the message it rewrote is read
 * back at once, as a send is), a dialog this client does not draw (`view`), or a refusal.
 *
 * **A refusal is an answer, not a throw.** The platform turns every error a service raises into
 * "the service refused that action" (`registry.ts`), and "this poll is closed" or "that app is
 * not installed" is the whole of what the person needs to hear. So the app's words — and
 * RocketChat's, when the app is not there — come back as `refused`, for the browser to say.
 */
export async function interact(
    ctx: ServiceContext,
    forms: FormsForPress,
    envelope: PluginRpcEnvelope
): Promise<Record<string, unknown>> {
    const payload = (envelope.payload ?? {}) as { blockId?: unknown; actionId?: unknown; value?: unknown };
    const message = await ctx.client.getContainer(envelope.containerId);
    if (message.type !== "rocketchat-message") {
        throw new Error("interact must be called on a message");
    }
    const messageId = configText(message, "messageId");
    const blockId = typeof payload.blockId === "string" ? payload.blockId : "";
    const actionId = typeof payload.actionId === "string" ? payload.actionId : "";
    const value = typeof payload.value === "string" ? payload.value : undefined;
    const action = findAction(readBlocks(configOf(message).blocks), { blockId, actionId, value });
    if (!messageId) {
        throw new Error("That message has no upstream id");
    }
    if (!action) {
        return { refused: "That is no longer in the message. It may have changed since it was drawn." };
    }
    const room = message.parentId ? await ctx.client.getContainer(message.parentId) : undefined;
    const roomId = room ? configText(room, "channelId") : "";
    if (!room || !roomId) {
        throw new Error("That message is not in a mirrored room");
    }
    const server = await ctx.serverOf(message.id);
    const source = await ctx.connect(server);
    let answer: UiAnswer;
    try {
        answer = await source.interact({ ...action, roomId, messageId });
    } catch (error) {
        return { refused: error instanceof Error ? error.message : "The app did not take that." };
    } finally {
        await source.close();
    }
    if (answer.kind === "error") {
        return { refused: answer.message };
    }
    await ctx.echo(server.id, room);
    if (answer.kind === "view") {
        return formFromPress(ctx, forms, room, configText(message, "threadId"), answer);
    }
    return { done: true };
}

/** What a press answers when the app opened a form: the draft now holding it, or the view itself. */
async function formFromPress(
    ctx: ServiceContext,
    forms: FormsForPress,
    room: Container,
    threadId: string,
    answer: Extract<UiAnswer, { kind: "view" }>
): Promise<Record<string, unknown>> {
    // A form opened from a message ("Add an option") is held by a draft like a command's
    // (ADR 0231), so it can be filled in, kept and submitted here.
    const made = await forms.draftForPress(room, threadId, answer).catch((error: unknown) => {
        ctx.logger.warn("could not keep an app's form as a draft", error);
        return undefined;
    });
    return made ? { form: made.draftId } : { view: answer.surface };
}

/**
 * Rewrites a message that has already been sent — what ↑ in an empty box starts.
 *
 * Called on the **message**, so the platform checks that this person may edit that container
 * before a byte leaves for RocketChat, exactly as `react` does. Whether the *server* will have
 * it is a separate question with a separate answer — its own setting, its own clock — and it
 * is left to the server: what comes back from a refusal is what the person is told, because a
 * rule about somebody else's system is not one this end should be paraphrasing.
 */
export async function edit(ctx: ServiceContext, envelope: PluginRpcEnvelope): Promise<{ edited: boolean }> {
    // `written` is the corrected text as written, for a message sent from Note (ADR 0025).
    const payload = (envelope.payload ?? {}) as { markdown?: string; written?: string };
    const message = await ctx.client.getContainer(envelope.containerId);
    if (message.type !== "rocketchat-message") {
        throw new Error("edit must be called on a message");
    }
    const messageId = configText(message, "messageId");
    const markdown = payload.markdown ?? "";
    if (!messageId) {
        throw new Error("That message has no upstream id");
    }
    if (!markdown.trim()) {
        // Deliberately not a delete. Emptying the box and pressing Enter is a slip, and the
        // gesture that removes a message should be the one that says so.
        throw new Error("An edited message cannot be empty");
    }
    const room = message.parentId ? await ctx.client.getContainer(message.parentId) : undefined;
    const channelId = room ? configText(room, "channelId") : "";
    if (!channelId) {
        throw new Error("That message is not in a mirrored room");
    }
    const server = await ctx.serverOf(message.id);
    const source = await ctx.connect(server);
    try {
        await source.edit(channelId, messageId, markdown);
    } finally {
        await source.close();
    }
    // A message that shows what was written goes on doing so: both halves are updated before
    // the read-back, so the mirror recognises the edit as this one (`sent`) and keeps the words.
    if (payload.written !== undefined && typeof configOf(message).written === "string") {
        await ctx.client.writeContent(message.id, payload.written, "replace");
        await ctx.client.updateContainer(message.id, {
            config: { ...configOf(message), written: payload.written, sent: markdown }
        });
    }
    // Back at once, so the transcript shows the new text where the old one was rather than at
    // the next poll — the same reason `send` syncs.
    if (room) {
        await ctx.echo(server.id, room);
    }
    return { edited: true };
}
