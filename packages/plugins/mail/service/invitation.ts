import { configOf, type PluginRpcEnvelope } from "@note/protocol";
import type { MailContext } from "./context.js";
import { ImapMailProvider } from "./imap.js";
import { readSettings, senderName } from "./provider.js";

/**
 * Sending a calendar invitation as iMIP (RFC 6047, §7.9) — the `sendInvitation` handler, and the
 * search that finds the copy it filed in `Sent` so the guest list can open what was sent.
 *
 * A module of its own because an invitation is a different act from a mail a person wrote, with
 * different rules, and shares nothing above the account's own SMTP.
 */

/** The three iMIP methods this service will put on a part. Anything else is a request (ADR 0029). */
function methodOf(value: unknown): "REQUEST" | "REPLY" | "CANCEL" {
    const upper = typeof value === "string" ? value.toUpperCase() : "";
    return upper === "REPLY" || upper === "CANCEL" ? upper : "REQUEST";
}

/**
 * The container of the copy a mail we sent left in `Sent`, found by its `Message-ID`.
 *
 * The id is ours — `ImapMailProvider.send` mints it precisely so that the mirror can recognise the
 * mail when it reads it back — and the mirror writes it into every message's config, so this is an
 * exact match rather than a guess at a subject. What it is *for* is the guest list on an event: a row
 * that says an invitation went at 09:12 should open the invitation, not merely assert it.
 *
 * Two levels: the conversation the copy was filed into (ADR 0027), and the folder itself for a mail
 * mirrored before that and not yet repaired. Bounded, because the mirror keeps a window of a folder's
 * history and not the whole of it — past that, "not found" is the truthful answer and costs a link,
 * never the send.
 */
async function sentCopy(context: MailContext, accountId: string, messageId: string): Promise<string | undefined> {
    for await (const folder of context.client.iterateChildren(accountId)) {
        if (folder.type !== "mail-folder" || configOf(folder).role !== "sent") {
            continue;
        }
        let seen = 0;
        for await (const child of context.client.iterateChildren(folder.id)) {
            if (configOf(child).messageId === messageId) {
                return child.id;
            }
            if (child.type === "mail-thread") {
                for await (const message of context.client.iterateChildren(child.id)) {
                    if (configOf(message).messageId === messageId) {
                        return message.id;
                    }
                }
            }
            if ((seen += 1) >= 500) {
                return undefined;
            }
        }
    }
    return undefined;
}

/**
 * An invitation, as iMIP (RFC 6047, §7.9): the same send, with the calendar's own iCalendar
 * carried beside the words.
 *
 * A separate handler rather than a flag on `send`, because the two are different acts with
 * different rules — a mail is what a person wrote, an invitation is generated from an event
 * and must never be editable text on its way out. It shares everything below the composition:
 * the account's own settings, the same SMTP, the same copy filed in `Sent`.
 */
export async function sendInvitation(
    context: MailContext,
    envelope: PluginRpcEnvelope
): Promise<{ sent: boolean; filed: boolean; containerId?: string }> {
    const payload = (envelope.payload ?? {}) as {
        to?: string[];
        subject?: string;
        markdown?: string;
        ics?: string;
        method?: string;
        fromName?: unknown;
    };
    const account = await context.client.getContainer(envelope.containerId);
    if (account.type !== "mail-account") {
        throw new Error("sendInvitation must be called on a mail account");
    }
    const to = (payload.to ?? []).filter((address) => address.includes("@"));
    if (to.length === 0) {
        throw new Error("An invitation needs somebody to go to");
    }
    if (!payload.ics?.includes("BEGIN:VCALENDAR")) {
        throw new Error("An invitation needs its iCalendar");
    }

    const secrets = await context.client.getSecrets(account.id);
    const settings = readSettings((account.config as Record<string, unknown>) ?? {}, secrets);
    const provider = new ImapMailProvider(settings);
    let sent;
    try {
        sent = await provider.send({
            to,
            cc: [],
            subject: payload.subject ?? "Invitation",
            markdown: payload.markdown ?? "",
            // The `method=` parameter of the `text/calendar` part, which is what tells the
            // far end's client whether this is a request, an answer to one, or a
            // cancellation (RFC 6047). It must match the `METHOD` inside the iCalendar.
            invitation: { method: methodOf(payload.method), ics: payload.ics },
            fromName: senderName(payload.fromName)
        });
    } finally {
        await provider.close();
    }
    context.logger.info(`invited ${to.join(", ")} from ${account.title} (${sent.messageId})`);
    // **Awaited**, unlike an ordinary send. The guest list is about to say "Invited at 09:12"
    // and offer to open what was sent, and it can only do that if the copy in `Sent` is a
    // container by the time this answers. A few seconds on a button somebody pressed once,
    // for a row that would otherwise be a claim with nothing behind it.
    const mirror = context.mirror();
    let containerId: string | undefined;
    try {
        await mirror.syncAccount(account.id);
        containerId = await sentCopy(context, account.id, sent.messageId);
    } catch (error) {
        // The mail has gone. A mirror pass that failed is a message that appears a minute
        // later, not an invitation that did not happen.
        context.logger.warn(`could not mirror ${account.title} after inviting`, error);
    }
    return { sent: true, filed: Boolean(sent.appended), ...(containerId ? { containerId } : {}) };
}
