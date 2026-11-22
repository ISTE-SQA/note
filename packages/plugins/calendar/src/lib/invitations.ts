import { formatWhen, inviteeKey, type EventFields, type Invitee, type Partstat } from "./model.js";
import type {
    Contact,
    ContactInvitation,
    ContainerContext,
    SendInvitationArgs,
    SendInvitationResult
} from "@note/plugin-api";
import { exceptionsOf } from "./exceptions.js";
import { writeIcs, type IcsEvent } from "./ics.js";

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
 * The appointment in words — and **nothing about this product**.
 *
 * An invitation goes to somebody outside: a colleague on a chat server, an address in a mailbox. They
 * have no account here, and a link into an instance they cannot open is at best noise in a message and
 * at worst an invitation that looks like it is asking them to sign up for something. So what travels
 * is the appointment: the sentence for a human, and the `.ics` beside it for their client. That is
 * ADR 0025's rule with the export doing the whole job — an event exports to iCalendar, which is what
 * an event *is* to every other system, and the copy that comes back through the mirror is drawn as the
 * event from that same file (`InvitationCard`, `MailBody`), with no URL needed to identify it.
 */
function wordsFor(
    title: string,
    fields: EventFields,
    locale: string,
    organizer: string,
    method: "REQUEST" | "CANCEL" = "REQUEST"
): string {
    const lines = [`**${title}**`, formatWhen(fields, locale)];
    if (fields.location) {
        lines.push(fields.location);
    }
    if (method === "CANCEL") {
        lines.push("", organizer ? `${organizer} has cancelled this.` : "This has been cancelled.");
        return lines.join("\n");
    }
    lines.push("", organizer ? `Invited by ${organizer}.` : "You are invited.");
    return lines.join("\n");
}

/** What an event sends its guests — the invitation, or with `CANCEL` the cancellation — carrying its iCalendar. */
export function invitationFor(input: {
    ctx: ContainerContext;
    title: string;
    fields: EventFields;
    /** Everybody on the list, so each invitation names the whole party as an invitation should. */
    invitees: Invitee[];
    now: Date;
    /**
     * The **event's** container, when the context is not the event's own.
     *
     * An event we organise has no `UID` of its own and borrows its container id, so this is the
     * identity every other client matches replies and updates by. The event screen's context *is* the
     * event and the default is right; the calendar grid's context is the calendar, and a cancellation
     * sent from there under the calendar's id would be a message about a meeting nobody has ever
     * heard of — the guests keep the original, and the second one appears beside it.
     */
    containerId?: string;
    /**
     * `REQUEST` unless this is calling the meeting off (ADR 0029). A `CANCEL` carries the same event
     * to the same people, so it is the same builder with one word changed rather than a second one
     * that will drift.
     */
    method?: "REQUEST" | "CANCEL";
    /**
     * The series' changed occurrences (ADR 0029), for a `REQUEST` about a series that has any.
     *
     * **An invitation to a series has to describe the series**, and a rule alone does not once one of
     * its occurrences has moved: the recipient's calendar draws the meeting on the Thursday it was
     * moved off, and neither end can tell. Same failure as an export without them, and the same fix —
     * extra components under the same `UID`, which is what every other client sends.
     *
     * What a `CANCEL` does with them is `writeIcs`'s rule, not this one's — it drops them, because
     * cancelling the master under that `UID` takes the whole series with it (RFC 5546). The senders
     * still skip *reading* them for a cancellation, which is a request saved rather than a rule.
     */
    overrides?: IcsEvent[];
}): ContactInvitation {
    const { ctx, fields, invitees } = input;
    const user = ctx.platform.user;
    const organizer = { name: user.displayName, address: user.email };
    const title = input.title || "Untitled event";
    const method = input.method ?? "REQUEST";
    const containerId = input.containerId ?? ctx.containerId;
    return {
        containerId,
        title,
        start: fields.start,
        end: fields.end,
        allDay: fields.allDay,
        ...(fields.location ? { location: fields.location } : {}),
        organizer,
        method,
        ics: writeIcs({
            uid: fields.uid || containerId,
            title,
            fields,
            ...(fields.notes.trim() ? { description: fields.notes.trim() } : {}),
            organizer,
            method,
            sequence: fields.sequence,
            ...(input.overrides?.length ? { overrides: input.overrides } : {}),
            // Only the ones with a mail address: an `ATTENDEE` is a `mailto:` in iCalendar, and a chat
            // handle written into one would be an address that bounces at every client that reads it.
            attendees: invitees
                .filter((invitee) => invitee.channel === "mail")
                .map((invitee) => ({
                    name: invitee.name,
                    address: invitee.address,
                    ...(invitee.partstat ? { partstat: invitee.partstat } : {})
                })),
            now: input.now
        }),
        text: wordsFor(title, fields, ctx.platform.locale, organizer.name, method)
    };
}

/**
 * Answering somebody else's invitation: `METHOD:REPLY`, one attendee, ours (ADR 0029).
 *
 * **The `UID` is theirs.** An invitation keeps its identity for its whole life, and a reply that
 * minted a new one would be a message no client on earth could match to the meeting it is about —
 * which is exactly what happens today, with no reply at all.
 *
 * The sequence is theirs too: a reply answers a particular version of an invitation, and quoting it
 * is how an organizer knows the answer is about the time they last sent rather than about the one
 * before it.
 */
export function replyFor(input: {
    ctx: ContainerContext;
    title: string;
    fields: EventFields;
    partstat: Partstat;
    now: Date;
}): ContactInvitation {
    const { ctx, fields } = input;
    const user = ctx.platform.user;
    const me = { name: user.displayName, address: user.email };
    const title = input.title || "Untitled event";
    const said = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "answered maybe to", "NEEDS-ACTION": "" }[
        input.partstat
    ];
    return {
        containerId: ctx.containerId,
        title,
        start: fields.start,
        end: fields.end,
        allDay: fields.allDay,
        ...(fields.location ? { location: fields.location } : {}),
        ...(fields.organizer ? { organizer: fields.organizer } : {}),
        method: "REPLY",
        ics: writeIcs({
            uid: uidOf(ctx, fields),
            title,
            fields,
            ...(fields.organizer ? { organizer: fields.organizer } : {}),
            method: "REPLY",
            sequence: fields.sequence,
            attendees: [{ ...me, partstat: input.partstat }],
            now: input.now
        }),
        text: [`**${title}**`, formatWhen(fields, ctx.platform.locale), "", `${me.name} ${said} this.`].join("\n")
    };
}

/**
 * The identity to quote: theirs when this event came from an invitation, ours when it did not.
 *
 * `writeIcs` used to always use the container id, which is right for an event this instance called
 * and wrong for every reply to one it did not.
 */
function uidOf(ctx: ContainerContext, fields: EventFields): string {
    return fields.uid || ctx.containerId;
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
                // The message that went, when the channel could name it: what the row opens.
                ...(answer?.containerId ? { containerId: answer.containerId } : {}),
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

/** Everybody who actually has an invitation. The only people a change or a cancellation is owed to. */
export function invitedAlready(fields: EventFields): Invitee[] {
    return fields.invitees.filter((invitee) => invitee.sentAt);
}

/**
 * Sends the first invitation to everybody who has not had one yet, and writes down what happened to
 * each of them as it goes.
 *
 * The front half of RFC 5546 to {@link tellInvitees}'s back half, and split out here for the same
 * reason that one was: it has **two callers**. The event screen's send button is one. Saving the
 * quick-create popup is the other — a person who wrote a guest list into the "new event" card has
 * asked for those people to be invited, and making them find the event afterwards and press a second
 * button was a step with nothing in it. Both of them are a click (§8, D14); the agent still has no
 * path to either.
 *
 * **Sequential, and persisted after every person.** Two people on two channels are two servers, and
 * one of them being down is not a reason for the other's invitation to be lost or sent twice. Each
 * result lands on its own row before the next is attempted, so pressing send again after a failure
 * retries exactly the ones that failed.
 *
 * Anybody already carrying a `sentAt` is skipped — a second press is a retry, not a second invitation.
 */
export async function sendPending(input: {
    ctx: ContainerContext;
    title: string;
    fields: EventFields;
    persist: (fields: EventFields) => Promise<void>;
    /** The event's container, when the caller's context is not it — see {@link invitationFor}. */
    containerId?: string;
    now?: Date;
}): Promise<{ fields: EventFields; sent: number; failed: number }> {
    let fields = input.fields;
    const recipients = fields.invitees.filter((invitee) => !invitee.sentAt);
    if (recipients.length === 0) {
        return { fields, sent: 0, failed: 0 };
    }

    const invitation = invitationFor({
        ctx: input.ctx,
        title: input.title || "Untitled event",
        fields,
        invitees: fields.invitees,
        now: input.now ?? new Date(),
        overrides: await seriesExceptions(input.ctx, fields, input.containerId),
        ...(input.containerId ? { containerId: input.containerId } : {})
    });

    let sent = 0;
    let failed = 0;
    for (const invitee of recipients) {
        try {
            const answer = await sendInvitation(input.ctx, invitee, invitation);
            fields = {
                ...fields,
                invitees: fields.invitees.map((row) => {
                    if (inviteeKey(row) !== inviteeKey(invitee)) {
                        return row;
                    }
                    // Which plugin took it is worth writing down even when it was already known: for a
                    // typed address it is the only moment this is ever learned.
                    const next: Invitee = { ...row, sentAt: answer.sentAt, providerId: answer.providerId };
                    if (answer.containerId) {
                        // The message that went, when the channel could name it: what the row opens.
                        next.messageId = answer.containerId;
                    }
                    // Removed rather than set to `undefined`: a spread does not delete a key, and a
                    // failure left behind under a row that now says "invited" is a row contradicting itself.
                    delete next.error;
                    return next;
                })
            };
            sent += 1;
        } catch (error) {
            fields = {
                ...fields,
                invitees: fields.invitees.map((row) =>
                    inviteeKey(row) === inviteeKey(invitee)
                        ? { ...row, error: error instanceof Error ? error.message : String(error) }
                        : row
                )
            };
            failed += 1;
        }
        await input.persist(fields);
    }
    return { fields, sent, failed };
}

/** What a send says afterwards, so the two callers word it the same way. */
export function sendOutcome(sent: number, failed: number): { message: string; kind: "success" | "error" } {
    if (failed === 0) {
        return { message: `${sent} invitation${sent === 1 ? "" : "s"} sent`, kind: "success" };
    }
    return { message: `${failed} invitation${failed === 1 ? "" : "s"} did not go`, kind: "error" };
}

/** Everybody holding an invitation that no longer says what the appointment says (ADR 0029). */
export function staleInvitees(fields: EventFields): Invitee[] {
    return invitedAlready(fields).filter((invitee) => needsResending(invitee, fields.changedAt));
}

/**
 * Tells the people who already have an invitation what has become of it (ADR 0029).
 *
 * One function for both halves of RFC 5546's back half, because they are one message with one word
 * different: an **update** is `METHOD:REQUEST` at a higher `SEQUENCE` — the same `UID`, so every
 * client on the other end moves the meeting it already has rather than drawing a second one — and a
 * **cancellation** is `METHOD:CANCEL`, which takes it off their calendar. Splitting them into two
 * senders would be two copies of the sequence rule, the who-gets-told rule and the write-as-you-go
 * rule, and they would drift.
 *
 * **Only to the people who were actually sent something.** Somebody added to the list and never
 * invited has nothing to be updated about, and mailing them about a meeting they have never heard of
 * is the sort of thing that makes people distrust a calendar.
 *
 * **Each channel is the one it went out on.** `sendInvitation` prefers the provider the row
 * remembers, so an update to a colleague invited over chat goes back over chat and a guest invited
 * from a mailbox is mailed from that mailbox — without this function knowing that either exists.
 *
 * **Written down as it goes**, like the first send: `persist` is called after the sequence is bumped
 * and again after every person, so a mail server that is down halfway leaves a list that says exactly
 * who was reached. Pressing the button again then retries the rest instead of telling the first half
 * twice.
 *
 * Nothing here sends by itself — every caller is a button (§8, D14).
 */
export async function tellInvitees(input: {
    ctx: ContainerContext;
    title: string;
    fields: EventFields;
    method: "REQUEST" | "CANCEL";
    persist: (fields: EventFields) => Promise<void>;
    /** The event's container, when the caller's context is not it — see {@link invitationFor}. */
    containerId?: string;
    now?: Date;
}): Promise<{ fields: EventFields; sent: number; failed: number }> {
    const now = input.now ?? new Date();
    const recipients = invitedAlready(input.fields);

    // Bumped before anything goes out, and saved before anything goes out. Every other client decides
    // whether to believe an arriving message by comparing this against the one it already holds, so a
    // message that left carrying a number this instance then forgot would be a message the next
    // update cannot beat.
    let fields: EventFields = {
        ...input.fields,
        sequence: input.fields.sequence + 1,
        ...(input.method === "CANCEL" ? { status: "CANCELLED" as const } : {})
    };
    await input.persist(fields);

    if (recipients.length === 0) {
        return { fields, sent: 0, failed: 0 };
    }

    const message = invitationFor({
        ctx: input.ctx,
        title: input.title || "Untitled event",
        fields,
        invitees: fields.invitees,
        now,
        method: input.method,
        ...(input.method === "REQUEST"
            ? { overrides: await seriesExceptions(input.ctx, fields, input.containerId) }
            : {}),
        ...(input.containerId ? { containerId: input.containerId } : {})
    });

    let sent = 0;
    let failed = 0;
    for (const invitee of recipients) {
        try {
            const answer = await sendInvitation(input.ctx, invitee, message);
            fields = {
                ...fields,
                invitees: fields.invitees.map((row) => {
                    if (inviteeKey(row) !== inviteeKey(invitee)) {
                        return row;
                    }
                    // `sentAt` moves forward, which is what takes this person off the stale list — the
                    // same field the first send writes, for the same reason.
                    const next: Invitee = { ...row, sentAt: answer.sentAt, providerId: answer.providerId };
                    if (answer.containerId) {
                        next.messageId = answer.containerId;
                    }
                    delete next.error;
                    return next;
                })
            };
            sent += 1;
        } catch (error) {
            fields = {
                ...fields,
                invitees: fields.invitees.map((row) =>
                    inviteeKey(row) === inviteeKey(invitee)
                        ? { ...row, error: error instanceof Error ? error.message : String(error) }
                        : row
                )
            };
            failed += 1;
        }
        await input.persist(fields);
    }
    return { fields, sent, failed };
}

/**
 * The exceptions to send with a series, and nothing for anything else.
 *
 * Asked only when there is a rule: an event that happens once has no exceptions, and an exception has
 * none of its own — so the common case costs no request at all.
 */
async function seriesExceptions(ctx: ContainerContext, fields: EventFields, containerId?: string): Promise<IcsEvent[]> {
    if (!fields.recurrence) {
        return [];
    }
    return await exceptionsOf(ctx, containerId ?? ctx.containerId);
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
