import type { Container } from "@note/protocol";
import type { MailContext } from "./context.js";

/**
 * Where a mail sits in the tree: the folder and account above it, and the messages a conversation
 * holds. A module of its own because sending, moving, marking read and saving a draft all start by
 * finding these, and the walk is the same for each.
 */

/** The mail a message or a conversation stands for: the message itself, or every message directly in the thread. */
export async function mailsOf(context: MailContext, target: Container): Promise<Container[]> {
    const messages: Container[] = [];
    if (target.type === "mail-message") {
        messages.push(target);
    } else {
        for await (const child of context.client.iterateChildren(target.id)) {
            if (child.type === "mail-message") {
                messages.push(child);
            }
        }
    }
    return messages;
}

/**
 * The first container at or above `from` of the given type — the folder a message is in, the account
 * that folder belongs to.
 *
 * Walked rather than counted, because the depth is not fixed: a mail sits directly in its folder until
 * somebody replies to it, and inside a thread afterwards (`mirror.ts`). Both shapes are in every
 * mailbox at once, so a fixed number of steps up is wrong for one of them.
 */
export async function ancestorOfType(context: MailContext, from: Container, type: string): Promise<Container> {
    let current: Container | undefined = from;
    for (let step = 0; step < 6 && current; step += 1) {
        if (current.type === type) {
            return current;
        }
        current = current.parentId ? await context.client.getContainer(current.parentId) : undefined;
    }
    throw new Error(`That container is not inside a ${type}`);
}
