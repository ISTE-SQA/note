import { formatWhen, type EventFields, type Invitee } from "./model.js";
import type {
    Contact,
    ContactInvitation,
    ContainerContext,
    SendInvitationArgs,
    SendInvitationResult
} from "@note/plugin-api";
import { writeIcs } from "./ics.js";

/**
 * Asking people to come (§7.9), from the calendar's side.
 *
 * Two capability calls and no knowledge of any channel. `contacts.search` is asked of *every* plugin
 * that knows people and the answers are merged; `contacts.sendInvitation` is asked of the one plugin
 * that owns the channel a given invitee is on. What travels between them is an appointment said
 * twice — as iCalendar for anything that can read it, in words for anything that cannot.
 *
 * **Nothing here sends by itself.** Every function in this file is called from a button, and the
 * capability that delivers is `humanOnly` in both providers' manifests: the agent may put an event in
 * a calendar and may write down who should be at it, and it may not tell them (§8, D14).
 */

/** What the pickers show while nothing has been typed. Small: this is a suggestion, not a directory. */
const restingLimit = 6;

/**
 * Asks every plugin that knows people, and reports each answer **as it lands**.
 *
 * Not `Promise.all`: the slowest provider would decide when the picker shows anything, and the chat
 * plugin reads a container per person. A caller that draws on `onAnswer` shows the mailbox instantly
 * and the colleagues a moment later, instead of an empty box until both are done.
 *
 * A provider that throws is named through `onFailure` rather than silently contributing nobody. One
 * plugin failing is not the search failing — an unreachable mail account must not take the chat
 * people down with it — but it must not look like "there is nobody" either.
 */
export async function searchContacts(
    ctx: ContainerContext,
    query: string,
    hooks: {
        onAnswer: (contacts: Contact[], providerId: string) => void;
        onFailure?: (providerId: string) => void;
        onProviders?: (count: number) => void;
    },
    limit = 8
): Promise<void> {
    const handles = await ctx.capabilities.all("contacts.search");
    hooks.onProviders?.(handles.length);

    await Promise.all(
        handles.map(async (handle) => {
            try {
                const answer = (await handle.invoke({
                    containerId: ctx.containerId,
                    query,
                    limit: query ? limit : restingLimit
                })) as { contacts?: Contact[] } | undefined;
                // The provider is not asked to name itself: the platform knows which handle answered,
                // and a plugin that got this wrong would be inviting people through somebody else.
                const contacts = (answer?.contacts ?? [])
                    .filter((contact) => contact.address)
                    .map((contact) => ({ ...contact, providerId: handle.providerId }));
                hooks.onAnswer(contacts, handle.providerId);
            } catch (error) {
                ctx.log.warn("a contacts provider did not answer", {
                    provider: handle.providerId,
                    error: String(error)
                });
                hooks.onFailure?.(handle.providerId);
            }
        })
    );
}

/** A contact, as it is written down on the event. */
export function inviteeOf(contact: Contact): Invitee {
    return {
        channel: contact.channel,
        address: contact.address,
        name: contact.name || contact.address,
        providerId: contact.providerId ?? "",
        ...(contact.containerId ? { containerId: contact.containerId } : {}),
        ...(contact.via ? { via: contact.via } : {})
    };
}

/**
 * What a typed line means when it matched nobody.
 *
 * Somebody who is not in any of the plugins' books is the ordinary case, not an error: a mail address
 * is a way to reach a person whether or not this product has met them. `@handle` is read as chat for
 * the same reason — it is how a person writes a chat handle everywhere else — and everything else is
 * not a way to reach anyone, so it is left alone rather than guessed at.
 */
export function typedContact(text: string): Contact | undefined {
    const value = text.trim();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        return { channel: "mail", address: value, name: value };
    }
    if (/^@[^\s@]+$/.test(value)) {
        return { channel: "chat", address: value.slice(1), name: value };
    }
    return undefined;
}

/**
 * The appointment in words, and — on a line of its own — **a link to the event**.
 *
 * That link is the other half of ADR 0025's rule. A container put into a message travels as an export
 * plus a link: the export here is the iCalendar, which is what an event *is* to every other system,
 * and the link is what makes the copy that comes back through the mirror still be the event rather
 * than a description of one. A link alone in a paragraph renders as the embed it came from
 * (`nodes.ts`), so inside Note the reader sees their own appointment; outside, it is a URL under an
 * invitation, which is what a URL is.
 */
function wordsFor(title: string, fields: EventFields, locale: string, organizer: string, url: string): string {
    const lines = [`**${title}**`, formatWhen(fields, locale)];
    if (fields.location) {
        lines.push(fields.location);
    }
    lines.push("", organizer ? `Invited by ${organizer}.` : "You are invited.");
    if (url) {
        // A markdown link rather than a bare URL: this dialect does not autolink, so a bare one
        // arrives back through the mirror as a run of text and renders as a run of text. Written this
        // way it is a link in RocketChat, a link in a mail client, and the event in here.
        lines.push("", `[${title}](${url})`);
    }
    return lines.join("\n");
}

export function invitationFor(input: {
    ctx: ContainerContext;
    title: string;
    fields: EventFields;
    /** Everybody on the list, so each invitation names the whole party as an invitation should. */
    invitees: Invitee[];
    now: Date;
}): ContactInvitation {
    const { ctx, fields, invitees } = input;
    const user = ctx.platform.user;
    const organizer = { name: user.displayName, address: user.email };
    const title = input.title || "Untitled event";
    return {
        containerId: ctx.containerId,
        title,
        start: fields.start,
        end: fields.end,
        allDay: fields.allDay,
        ...(fields.location ? { location: fields.location } : {}),
        organizer,
        ics: writeIcs({
            uid: ctx.containerId,
            title,
            fields,
            ...(fields.notes.trim() ? { description: fields.notes.trim() } : {}),
            organizer,
            // Only the ones with a mail address: an `ATTENDEE` is a `mailto:` in iCalendar, and a chat
            // handle written into one would be an address that bounces at every client that reads it.
            attendees: invitees
                .filter((invitee) => invitee.channel === "mail")
                .map((invitee) => ({ name: invitee.name, address: invitee.address })),
            now: input.now
        }),
        text: wordsFor(
            title,
            fields,
            ctx.platform.locale,
            organizer.name,
            `${window.location.origin}/c/${ctx.containerId}`
        )
    };
}

/**
 * Hands one invitation to the plugin that owns the invitee's channel.
 *
 * Which plugin, in order of what is actually known:
 *
 * 1. **The one they came from.** A contact picked out of a mailbox is delivered by that mail plugin,
 *    which is what lets the list say *how* each person will be reached before anything is sent.
 * 2. **Whoever accepts.** An address somebody typed came from nowhere and has no provider; asking
 *    each in turn is the honest resolution, and a provider whose channel does not match refuses
 *    immediately and cheaply. Picking "the first one" instead worked only for as long as the mail
 *    plugin happened to register before the chat plugin — a load order, standing in for a decision.
 *
 * Which one accepted comes back, so the row can remember it and a second send goes straight there.
 */
export async function sendInvitation(
    ctx: ContainerContext,
    invitee: Invitee,
    invitation: ContactInvitation
): Promise<SendInvitationResult & { providerId: string }> {
    const handles = await ctx.capabilities.all("contacts.sendInvitation");
    if (handles.length === 0) {
        throw new Error("Nothing here can send an invitation: no mail account and no chat server.");
    }
    const known = handles.find((candidate) => candidate.providerId === invitee.providerId);
    const order = known ? [known] : handles;

    let firstFailure: unknown;
    for (const handle of order) {
        const args: SendInvitationArgs = {
            containerId: ctx.containerId,
            to: {
                channel: invitee.channel,
                address: invitee.address,
                name: invitee.name,
                ...(invitee.containerId ? { containerId: invitee.containerId } : {}),
                ...(invitee.via ? { via: invitee.via } : {}),
                providerId: handle.providerId
            },
            invitation
        };
        try {
            const answer = (await handle.invoke(args)) as Partial<SendInvitationResult> | undefined;
            return {
                sentAt: answer?.sentAt ?? new Date().toISOString(),
                ...(answer?.detail ? { detail: answer.detail } : {}),
                providerId: handle.providerId
            };
        } catch (error) {
            firstFailure ??= error;
        }
    }
    throw firstFailure instanceof Error ? firstFailure : new Error(String(firstFailure));
}

/** "in 20 minutes", "on Thursday" — no. This is the plain stamp the row shows after it has gone. */
export function sentLabel(iso: string, locale: string): string {
    const at = new Date(iso);
    return Number.isNaN(at.getTime())
        ? "sent"
        : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at);
}

/** Whether the event has moved since an invitation went out, which is when a resend is worth offering. */
export function needsResending(invitee: Invitee, changedAt: string | undefined): boolean {
    if (!invitee.sentAt || !changedAt) {
        return false;
    }
    const sent = new Date(invitee.sentAt).getTime();
    const changed = new Date(changedAt).getTime();
    return Number.isFinite(sent) && Number.isFinite(changed) && changed - sent > 2000;
}
