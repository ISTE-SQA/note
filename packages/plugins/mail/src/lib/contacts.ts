import type {
    Capability,
    Contact,
    ContactSearchArgs,
    ContainerContext,
    SendInvitationArgs,
    SendInvitationResult
} from "@note/plugin-api";

/**
 * The people who have written to you, offered to the rest of the product, and the mail half of an
 * invitation (§7.9).
 *
 * **The address book is the mailbox.** Mail has no contacts store and does not need one: everybody
 * worth writing to has already appeared in a `From`, a `To` or a `Cc` of something mirrored here, and
 * an address that has never been seen is one somebody can simply type. The service builds the book by
 * walking the account it is asked about — see `service/contacts.ts` — because that walk must not cross
 * accounts, and only the account's own subtree is this user's to read.
 *
 * **Sending is iMIP** (RFC 6047): the same SMTP path a written mail takes, with the calendar's own
 * iCalendar carried as `METHOD:REQUEST`. Outlook, Thunderbird, Gmail and Apple Mail all show that as
 * an invitation with buttons on it, which is the entire point of doing it this way rather than
 * attaching a file called `event.ics` and hoping.
 */

interface AccountRef {
    id: string;
    title: string;
}

/** The accounts this user can reach, most recently touched first. Empty is a fine answer. */
async function accounts(ctx: ContainerContext): Promise<AccountRef[]> {
    const hits = await ctx.containers.search("", { types: ["mail-account"], limit: 10 });
    return hits.map((hit) => ({ id: hit.id, title: hit.title }));
}

export const searchContacts: Capability = {
    name: "contacts.search",
    description: "People who have written to, or been written to from, this account's mailboxes.",
    argsSchema: {
        type: "object",
        properties: {
            query: { type: "string", description: "Empty means the correspondents seen most recently." },
            limit: { type: "number" }
        }
    },

    async invoke(args, ctx): Promise<{ contacts: Contact[] }> {
        const input = (args ?? {}) as ContactSearchArgs;
        const limit = Math.min(Math.max(input.limit ?? 8, 1), 25);
        const contacts: Contact[] = [];

        for (const account of await accounts(ctx)) {
            try {
                const answer = (await ctx.rpc({
                    containerId: account.id,
                    action: "contacts",
                    payload: { query: input.query ?? "", limit },
                    // Reading who has written to a mailbox is reading the mailbox.
                    permission: "view"
                })) as { contacts?: { address: string; name: string; detail?: string }[] };

                for (const found of answer.contacts ?? []) {
                    contacts.push({
                        channel: "mail",
                        address: found.address,
                        name: found.name || found.address,
                        detail: found.detail ? `${found.detail} · ${account.title}` : account.title,
                        // The mailbox, not the person: an address off an old mail is not a container.
                        // It is what makes the invitation leave from the account it was found in.
                        via: account.id
                    });
                }
            } catch (error) {
                ctx.log.warn("could not read the correspondents of a mailbox", {
                    account: account.id,
                    error: String(error)
                });
            }
        }
        return { contacts: contacts.slice(0, limit) };
    }
};

export const sendInvitation: Capability = {
    name: "contacts.sendInvitation",
    description: "Mails this invitation as iMIP — the appointment in words, with its iCalendar beside it.",
    humanOnly: true,
    argsSchema: {
        type: "object",
        properties: {
            containerId: { type: "string" },
            to: { type: "object" },
            invitation: { type: "object" }
        },
        required: ["to", "invitation"]
    },

    async invoke(args, ctx): Promise<SendInvitationResult> {
        const input = (args ?? {}) as SendInvitationArgs;
        const to = input.to;
        if (!to || to.channel !== "mail") {
            throw new Error("The mail plugin can only invite people by mail.");
        }

        // The account the contact came out of, when it came out of one — so an invitation to somebody
        // from the work mailbox goes out from the work mailbox, and the reply lands where it belongs.
        const known = await accounts(ctx);
        const accountId = to.via && known.some((account) => account.id === to.via) ? to.via : known[0]?.id;
        if (!accountId) {
            throw new Error("There is no mail account here to send from.");
        }

        // What the far end's client will call this, and what a person reading the subject will
        // (ADR 0029). A reply that arrives titled "Invitation:" reads as a second invitation.
        const method = input.invitation.method ?? "REQUEST";
        const subject = {
            REQUEST: `Invitation: ${input.invitation.title}`,
            REPLY: `Re: ${input.invitation.title}`,
            CANCEL: `Cancelled: ${input.invitation.title}`
        }[method];

        const filed = (await ctx.rpc({
            containerId: accountId,
            action: "sendInvitation",
            payload: {
                to: [to.address],
                subject,
                markdown: input.invitation.text,
                ics: input.invitation.ics,
                method,
                fromName: ctx.platform.user.displayName
            }
        })) as { containerId?: string };

        const account = known.find((candidate) => candidate.id === accountId);
        return {
            sentAt: new Date().toISOString(),
            detail: `Mailed to ${to.address}${account ? ` from ${account.title}` : ""}`,
            // The copy in `Sent`, so the row can open the mail that went. Absent if the mirror has
            // not filed it yet, which is a missing link and not a failed invitation.
            ...(filed.containerId ? { containerId: filed.containerId } : {})
        };
    }
};
