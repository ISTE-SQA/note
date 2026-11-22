import type { Container, PluginRpcEnvelope } from "@note/protocol";
import type { MailContext } from "./context.js";

/**
 * A thread's text projection (ADR 0036): the one part of mail whose text this service composes,
 * rather than the platform reading it directly. A module of its own because it is what the assistant
 * reads a conversation through, and the headers it adds are there for that reader.
 */

/**
 * How many messages of one thread its projection includes. A conversation that has gone on longer
 * than this is one the shared character budget would have cut anyway; saying so is better than
 * stopping mid-sentence.
 */
const maxThreadMessages = 50;

/**
 * Who sent one message of a thread, and when — the line a reader needs and a **drafter** needs more.
 *
 * A `mail-message` is `document@1`, so the platform reads its body directly and never asks this
 * service about it; the headers live in `container.config` and were therefore in nothing anybody
 * could read. That is fine for "what does this thread say" and wrong for the one job §8 gives the
 * assistant here: asked to reply to a mail on 2026-08-24 it wrote a good draft and left the To field
 * empty, because there was no address anywhere in what it had been shown.
 *
 * A thread is the only place this can be added — it is the one part of mail whose text this service
 * composes — and it is also the place a reply is written, so it is the right one.
 */
function header(container: Container): string {
    const raw = (container.config ?? {}) as Record<string, unknown>;
    const line = (key: string): string => (typeof raw[key] === "string" ? (raw[key] as string) : "");
    const to = Array.isArray(raw.to) ? raw.to.filter((entry): entry is string => typeof entry === "string") : [];
    const name = line("fromName");
    const from = line("from");
    const parts: string[] = [];
    if (from || name) {
        parts.push(`From: ${name && from ? `${name} <${from}>` : name || from}`);
    }
    if (to.length > 0) {
        parts.push(`To: ${to.join(", ")}`);
    }
    if (line("date")) {
        parts.push(`Date: ${line("date")}`);
    }
    return parts.join("\n");
}

/**
 * A thread's text (ADR 0036): every message in it, in order, one after another.
 *
 * This is the projection the M7 promise was about — "the agent can read a thread and draft a
 * reply" — and it is composed rather than stored. Each message is a `document@1` container the
 * *platform* can read by itself, so what this adds is the one thing the platform cannot know:
 * that these particular children are a conversation, and in what order they were said.
 *
 * The ticket is passed on every read, which is what keeps a thread of four hundred messages
 * inside the same character budget as anything else rather than being a way around it.
 */
export async function threadText(context: MailContext, envelope: PluginRpcEnvelope): Promise<{ text: string }> {
    const payload = (envelope.payload ?? {}) as { ticket?: string };
    const parts: string[] = [];
    let count = 0;
    for await (const child of context.client.iterateChildren(envelope.containerId, { limit: 100 })) {
        if (count >= maxThreadMessages) {
            parts.push("[…more messages in this thread, not shown]");
            break;
        }
        count += 1;
        const body = await context.client
            .getContainerText(child.id, payload.ticket)
            .then((answer) => answer.text)
            .catch(() => "");
        parts.push([`## ${child.title || "(no subject)"}`, header(child), body.trim()].filter(Boolean).join("\n\n"));
    }
    return { text: parts.join("\n\n") };
}
