import type { JsonSchema } from "@note/protocol";

/**
 * People, and inviting them (§7.9).
 *
 * The platform has no address book and does not want one. What it has is plugins that already know
 * people for their own reasons — the chat plugin has met everybody who has spoken in a room, mail has
 * everybody who has ever written to you — and two capabilities that let the rest of the product ask
 * them:
 *
 * - **`contacts.search`** is answered by *every* plugin that knows people (`capabilities.all`), and
 *   the answer is the union. A caller merges; the platform does not pretend that Anna in chat and
 *   `anna@example.org` in the mailbox are the same human, because it cannot know that they are.
 * - **`contacts.sendInvitation`** is answered by the plugin that owns the channel. The calendar knows
 *   what an appointment is and writes the iCalendar; it does not know SMTP, and it never will —
 *   putting the invitation on somebody's mail server is the mail plugin's job, and putting it in
 *   somebody's chat is the chat plugin's.
 *
 * Both are ordinary capabilities: named, resolved through the platform, logged with both plugin ids,
 * and absent rather than broken when the plugin that would answer is not installed.
 *
 * **A provider only offers channels it can deliver.** The chat plugin knows the mail addresses of the
 * people on its servers and must still not return them as `mail` contacts: the caller sends through
 * the plugin that offered the contact, so an address offered by something that cannot post it is an
 * invitation that fails at the last step. Mail addresses come from mail.
 */

/** How a contact is reached. The channel decides what an `address` is and who can deliver to it. */
export type ContactChannel = "mail" | "chat";

/** One person a plugin can reach, as `contacts.search` answers. */
export interface Contact {
    channel: ContactChannel;
    /** The mail address, or the chat handle. What identifies them *on that channel*. */
    address: string;
    /** What to show: a display name, falling back to the address. */
    name: string;
    /** The second line — a handle, the mailbox they were seen in, what they are doing. */
    detail?: string;
    /**
     * The container this contact *is*, when it is one: a chat person has a container, an address
     * read off an old mail does not. What makes a contact openable when there is something to open.
     */
    containerId?: string;
    /**
     * The container the provider will act *through* — the mailbox this address was seen in, the chat
     * server this handle is on. Carried back on the invitee so that the invitation leaves from the
     * same account the contact came out of, rather than from whichever one happens to be first.
     */
    via?: string;
    /** Which plugin answered. Filled in by the platform from the handle, not by the provider. */
    providerId?: string;
}

/**
 * What is being delivered: one appointment, said twice — once as iCalendar for anything that can read
 * it, once in words for anything that cannot.
 *
 * Both halves are the calendar's own work. A channel plugin decides how to carry them (an iMIP part,
 * a message, an attachment) and nothing more; it is deliberately not asked to format a date.
 */
export interface ContactInvitation {
    /** The event. Also the container the platform checks the caller's permission on. */
    containerId: string;
    title: string;
    /** ISO instants, or `YYYY-MM-DD` when `allDay` — the calendar's own storage shape (ADR 0021). */
    start: string;
    end: string;
    allDay: boolean;
    location?: string;
    /** Who is asking, as the far end should see it. */
    organizer?: { name: string; address: string };
    /** The iCalendar text (RFC 5546, RFC 6047). What makes a mail an invitation. */
    ics: string;
    /**
     * What this message is, matching the `METHOD` inside {@link ics} (ADR 0029).
     *
     * `REQUEST` when absent, which is what an invitation is and what every caller sent before replies
     * existed. A provider needs it for two things it cannot read out of the iCalendar without
     * parsing it: the `method=` parameter on the `text/calendar` part, which is what makes the far
     * end treat the mail as a reply rather than as a second invitation, and the subject line.
     */
    method?: "REQUEST" | "REPLY" | "CANCEL";
    /** The same appointment in words, for a channel with no iCalendar in it. */
    text: string;
}

/** `contacts.search` takes this. `limit` is a request, not a promise. */
export interface ContactSearchArgs {
    containerId?: string;
    /** Empty means "whoever you know", most recent first — what a picker shows before anything is typed. */
    query: string;
    limit?: number;
}

export interface ContactSearchResult {
    contacts: Contact[];
}

/** `contacts.sendInvitation` takes this: one invitation, one recipient. */
export interface SendInvitationArgs {
    containerId: string;
    to: Contact;
    invitation: ContactInvitation;
}

export interface SendInvitationResult {
    /** When it went, ISO. The calendar records this against the invitee. */
    sentAt: string;
    /** What it did, in words, for the line the person reads: "Mailed to anna@example.org". */
    detail?: string;
    /**
     * **The message that went** — the container of the mail in `Sent`, of the chat message posted.
     *
     * So that a guest list is not a set of claims: a row saying somebody was invited at 09:12 opens
     * the invitation they were sent. Optional because it is a fact about the *mirror* rather than
     * about the send — a provider whose copy has not been filed yet answers without it, and the
     * invitation went all the same.
     */
    containerId?: string;
}

/**
 * The `argsSchema` a provider's manifest declares for `contacts.search`, and for
 * `contacts.sendInvitation` below. Every provider is asked the same question by the same caller, so
 * there is one copy of what the registry checks the arguments against, beside the types they mirror.
 */
export const contactSearchArgsSchema: JsonSchema = {
    type: "object",
    properties: {
        query: { type: "string" },
        limit: { type: "number" }
    }
};

/** The manifest's `argsSchema` for `contacts.sendInvitation`; see {@link contactSearchArgsSchema}. */
export const sendInvitationArgsSchema: JsonSchema = {
    type: "object",
    properties: {
        containerId: { type: "string" },
        to: { type: "object" },
        invitation: { type: "object" }
    },
    required: ["to", "invitation"]
};
