import { maybeContainer } from "@note/plugin-api";
import type {
    Capability,
    Contact,
    ContactSearchArgs,
    ContainerContext,
    SendInvitationArgs,
    SendInvitationResult
} from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The people on the chat servers, offered to the rest of the product (§7.9).
 *
 * This plugin already mirrors everybody it has seen speak as a `rocketchat-user` container, which is
 * what makes answering `contacts.search` almost free: the platform's own index finds them by name,
 * scoped to this type and to what *this user* may read, so the search cannot see further than the
 * person doing it.
 *
 * **Only chat contacts come out of here**, never the mail addresses these people also have. A caller
 * delivers through whichever plugin offered the contact, and this one can post a message and cannot
 * send a mail; offering an address it cannot deliver to would be an invitation that fails at the last
 * step. Mail's own provider knows those addresses anyway.
 */

function text(container: Container, key: string): string {
    const config = (container.config as Record<string, unknown> | null) ?? {};
    return typeof config[key] === "string" ? (config[key] as string) : "";
}

/** The server a person hangs under, so an invitation leaves through the same one they were found on. */
async function serverOf(ctx: ContainerContext, person: Container): Promise<string | undefined> {
    let current: Container | undefined = person;
    // people → server is two hops; the loop is for the day a section is added between them.
    for (let hops = 0; current && hops < 4; hops++) {
        if (current.type === "rocketchat-server") {
            return current.id;
        }
        // A failed lookup leaves the contact without `via`, which is what an unknown server means.
        current = current.parentId
            ? await maybeContainer(ctx.containers, current.parentId).catch(() => undefined)
            : undefined;
    }
    return undefined;
}

export const searchContacts: Capability = {
    name: "contacts.search",
    description: "The people on this account's chat servers, by name or handle.",
    argsSchema: {
        type: "object",
        properties: {
            query: { type: "string", description: "Empty means the people most recently seen." },
            limit: { type: "number" }
        }
    },

    async invoke(args, ctx): Promise<{ contacts: Contact[] }> {
        const input = (args ?? {}) as ContactSearchArgs;
        const limit = Math.min(Math.max(input.limit ?? 8, 1), 25);
        const hits = await ctx.containers.search(input.query ?? "", { types: ["rocketchat-user"], limit });

        const contacts: Contact[] = [];
        for (const hit of hits) {
            const person = await ctx.containers.get(hit.id).catch(() => undefined);
            if (!person) {
                continue;
            }
            const username = text(person, "username");
            // Inviting yourself to your own appointment is not a thing anybody means to do.
            if (!username || (person.config as Record<string, unknown> | null)?.self === true) {
                continue;
            }
            const status = text(person, "status");
            const via = await serverOf(ctx, person);
            contacts.push({
                channel: "chat",
                address: username,
                name: text(person, "name") || username,
                detail: `@${username}${status && status !== "offline" ? ` · ${status}` : ""}`,
                containerId: person.id,
                ...(via ? { via } : {})
            });
        }
        return { contacts };
    }
};

/**
 * Delivering one invitation as a direct message.
 *
 * Nothing new upstream: this is the *existing* pair of service actions — open the direct room
 * (idempotent, so an invitation sent twice does not make a second conversation) and post to it. What
 * arrives is the appointment in words, because a chat client has nowhere to put an iCalendar file
 * and a person reading it wants the sentence anyway.
 *
 * `humanOnly`, and that is the whole of §8 in one flag: the agent may draft a message and may write
 * a guest list, and it may not put either in front of another human being.
 */
export const sendInvitation: Capability = {
    name: "contacts.sendInvitation",
    description: "Sends an invitation to this person as a direct message on the chat server.",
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
        if (!to || to.channel !== "chat") {
            throw new Error("The chat plugin can only invite people by chat.");
        }

        const personId = to.containerId ?? (await findPerson(ctx, to.address));
        if (!personId) {
            throw new Error(`Nobody on the chat server goes by @${to.address}.`);
        }

        // The room first: `im.create` upstream, mirrored back, and the container id of the
        // conversation to post into. Both calls are the platform's — the browser never reaches
        // RocketChat (D4) and the permission on each container is checked on the way past.
        const opened = (await ctx.rpc({
            containerId: personId,
            action: "startDirectMessage"
        })) as { containerId?: string };
        if (!opened.containerId) {
            throw new Error("The conversation was opened on the server but has not been mirrored here yet.");
        }

        // The invitation itself, not a description of one: the same iCalendar the mail carries, posted
        // as a file on the message. RocketChat has no invitation object of its own — an `.ics` on the
        // message *is* the invitation there, and it is what a client offers to put in a calendar
        // (ADR 0025's rule, with the format the channel supports: an event exports to iCalendar the
        // way a table exports to a picture).
        //
        // Stored against the room, which is this plugin's own container: the service reads the bytes
        // back through the platform, and a chat service asking for a blob on somebody's calendar
        // event would be reaching into a container type that is not its own.
        const attachments: { blobId: string; containerId: string; filename: string; contentType: string }[] = [];
        try {
            const file = new File([input.invitation.ics], "invite.ics", { type: "text/calendar" });
            const stored = await ctx.blobs.upload(opened.containerId, file, { role: "outbound" });
            attachments.push({
                blobId: stored.id,
                containerId: opened.containerId,
                filename: "invite.ics",
                contentType: "text/calendar"
            });
        } catch (error) {
            // The words are the invitation as far as a person reading the message is concerned. A
            // failed upload must not swallow it — better an invitation without the file than none.
            ctx.log.warn("could not attach the invitation to the message", { error: String(error) });
        }

        const posted = (await ctx.rpc({
            containerId: opened.containerId,
            action: "send",
            payload: { markdown: input.invitation.text, attachments }
        })) as { containerId?: string };

        return {
            sentAt: new Date().toISOString(),
            detail: attachments.length > 0 ? `Invited @${to.address}` : `Messaged @${to.address}`,
            // The message itself, so the guest list can open what was actually sent rather than
            // asserting that something was. Absent when the mirror has not filed it yet.
            ...(posted.containerId ? { containerId: posted.containerId } : {})
        };
    }
};

/** The person container behind a typed `@handle`, when this account has ever seen them speak. */
async function findPerson(ctx: ContainerContext, handle: string): Promise<string | undefined> {
    const hits = await ctx.containers.search(handle, { types: ["rocketchat-user"], limit: 10 });
    for (const hit of hits) {
        const person = await ctx.containers.get(hit.id).catch(() => undefined);
        if (person && text(person, "username").toLowerCase() === handle.toLowerCase()) {
            return person.id;
        }
    }
    return undefined;
}
