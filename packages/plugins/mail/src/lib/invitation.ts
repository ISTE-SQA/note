import { text } from "./config.js";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The mail half of `mail → calendar` (`Note.md` §7.6, §2.5): noticing that a message is an
 * invitation, and offering to put it in a calendar.
 *
 * **Only a real invitation counts** (2026-09-21). This used to hand the body to the calendar as well,
 * to find a date written in prose, and nearly every mail from Outlook tripped it — the quoted
 * "Sent: Monday, 21 September 2026 09:14" header of a reply is a date in prose — so the bar was on
 * every message and meant nothing. An appointment is a `text/calendar` part; a date in a sentence is
 * not one, and the reader can still make an event themselves.
 *
 * **Nothing here knows what iCalendar is.** Reading an invitation is the calendar's business, so
 * this module finds the *bytes* — an attachment whose content type says `text/calendar` — and hands
 * them to `calendar.readInvitation`. Two consequences, both deliberate:
 * mail carries no second parser to drift out of step with the calendar's, and a platform with no
 * calendar plugin installed simply shows no bar, because `capabilities.get` answers `undefined`
 * (`client/src/lib/capabilities.ts`).
 *
 * **It offers; it does not act.** An event is created when somebody presses the button, never
 * because a message was rendered — a newsletter with a date in it is not an appointment, and the
 * only way to tell the difference is to ask.
 */

export interface DetectedEvent {
    title: string;
    /** "Thu 20 Aug 2026, 14:00–15:30", formatted by the calendar in the platform's locale. */
    label: string;
    /** Opaque here: the fields as the calendar plugin returns them, passed straight back to it. */
    fields: Record<string, unknown>;
    /**
     * What the sender is doing (ADR 0029): `REQUEST`, `REPLY`, `CANCEL`, or empty.
     *
     * Read by the calendar out of the message's own `METHOD` and passed straight through. Mail acts
     * on it in exactly one way — a reply or a cancellation about an event this instance has is handed
     * back to the calendar to record — and knows nothing else about what those words mean.
     */
    method: string;
    /** The iCalendar bytes this was read from, kept so an answer can be recorded without re-reading. */
    ics: string;
    /**
     * The event this invitation *is*, when it is one that exists here and this reader may see it.
     *
     * Answered by the calendar (`UID` is the container id it wrote), never derived here: mail knows
     * that events exist and nothing about how they are identified. Present for an invitation sent
     * from this instance — the copy in `Sent`, and the one the colleague on the other side of this
     * installation received — and absent for anything that arrived from a stranger's Outlook.
     */
    containerId?: string;
}

interface ReadResult {
    events: {
        title?: string;
        label?: string;
        fields?: Record<string, unknown>;
        containerId?: string;
        method?: string;
    }[];
}

/** Attachments a mail carries that are calendar invitations rather than files to open. */
export function invitationAttachments(children: readonly Container[]): Container[] {
    return children.filter((child) => {
        const contentType = text(child, "contentType").toLowerCase();
        return contentType.startsWith("text/calendar") || child.title.toLowerCase().endsWith(".ics");
    });
}

/** The invitation this message carries, or nothing. A date in the body is not looked for. */
export async function detectEvent(
    ctx: ContainerContext,
    container: Container,
    children: readonly Container[]
): Promise<DetectedEvent | undefined> {
    const attachments = invitationAttachments(children);
    if (attachments.length === 0) {
        return undefined;
    }
    const calendar = await ctx.capabilities.get("calendar.readInvitation");
    if (!calendar) {
        return undefined;
    }

    let ics = "";
    for (const attachment of attachments) {
        const blobId = text(attachment, "blobId");
        if (!blobId) {
            continue;
        }
        try {
            const bytes = await ctx.blobs.bytes(blobId, attachment.id);
            ics = new TextDecoder().decode(bytes);
            break;
        } catch (error) {
            // One attachment that cannot be read is not a reason to stop looking at the next.
            ctx.log.debug("could not read a calendar attachment", { error: String(error) });
        }
    }

    if (!ics) {
        return undefined;
    }
    try {
        const result = (await calendar.invoke({ ics })) as ReadResult;
        const first = result?.events?.[0];
        if (!first?.fields) {
            return undefined;
        }
        return {
            // An invitation names itself, usually; the subject is the fallback.
            title: first.title?.trim() || container.title || "Event",
            label: first.label ?? "",
            fields: first.fields,
            method: (first.method ?? "").toUpperCase(),
            ics,
            ...(first.containerId ? { containerId: first.containerId } : {})
        };
    } catch (error) {
        ctx.log.warn("the calendar could not read this message", { error: String(error) });
        return undefined;
    }
}

/**
 * Which calendar an invitation goes into — the account's setting, or a question asked once.
 *
 * The account's own choice first, then a question, and **the answer is written back to the account**
 * so that it is asked once and not once per browser session (ADR 0027). The session variable below
 * survives only as the fallback for somebody who may read an account and not configure it.
 *
 * There used to be no default at all, and the reasoning was sound while it held: a plugin's settings
 * are instance-wide (§2.3), so one calendar would have to serve every account in the deployment, and
 * a container id in a text field goes stale silently when the calendar is renamed, shared away or
 * deleted. Both objections were about *where* the setting lived, and both are answered now — it is on
 * the **account**, which is the thing that has a calendar, and it is a picker (`x-note-container`)
 * rather than a text field, so nobody types a uuid.
 *
 * A stale id is still possible, because a calendar can be deleted after it was chosen. That is not
 * checked here: `calendar.createEvent` goes through the platform's one ACL guard on the user's
 * behalf, so a calendar that has gone or is no longer writable fails there, and the fallback below is
 * the same question the user would have been asked anyway.
 */
let chosenCalendar: string | undefined;

/**
 * The calendar an invitation goes into: the account's configured one, the one chosen earlier in this
 * window, or one the person picks now — undefined when they pick none.
 */
export async function chooseCalendar(ctx: ContainerContext, account?: Container): Promise<string | undefined> {
    const configured = account ? text(account, "calendarId") : "";
    if (configured) {
        return configured;
    }
    if (chosenCalendar) {
        return chosenCalendar;
    }
    const picked = await ctx.ui.pickContainer({ title: "Which calendar?", types: ["calendar"] });
    if (!picked) {
        return undefined;
    }
    chosenCalendar = picked;
    if (account) {
        try {
            // Remembered where the setting lives, so the dialog is a question and not a habit. It is
            // the same field the account dialog offers, so answering here and answering there are the
            // same act — and a reader with only `view` on the account simply keeps the session's
            // answer, which is what the variable above was always for.
            await ctx.containers.update(account.id, {
                config: { ...((account.config as Record<string, unknown> | null) ?? {}), calendarId: picked }
            });
        } catch (error) {
            ctx.log.debug("could not remember the calendar on the account", { error: String(error) });
        }
    }
    return picked;
}

/**
 * Hands a reply or a cancellation back to the calendar to record (ADR 0029).
 *
 * Mail's whole part in this is *carrying* it: the message arrived here, the calendar owns what it
 * means. Nothing happens for an ordinary invitation, for a message about an event this instance does
 * not have, or where there is no calendar plugin at all.
 *
 * Called on render, not from a button, and that is the one decision in it. "It offers, it does not
 * act" is about a *guess* — a date in a newsletter is not an appointment — and this is not one: an
 * attendee saying whether they are coming, or an organizer calling a meeting off, is a statement they
 * are entitled to make about a meeting that already exists here. A button would mean a guest list
 * that is right only for the replies somebody remembered to click.
 */
export async function applyResponse(ctx: ContainerContext, detected: DetectedEvent): Promise<string | undefined> {
    if (detected.method !== "REPLY" && detected.method !== "CANCEL") {
        return undefined;
    }
    const apply = await ctx.capabilities.get("calendar.applyResponse");
    if (!apply) {
        return undefined;
    }
    try {
        const result = (await apply.invoke({ ics: detected.ics })) as { applied?: string; detail?: string };
        return result?.applied && result.applied !== "nothing" ? (result.detail ?? "Recorded") : undefined;
    } catch (error) {
        ctx.log.warn("could not record what this message says about the event", { error: String(error) });
        return undefined;
    }
}

/**
 * The mail account a message belongs to, by walking up.
 *
 * Not a fixed number of steps: a mail in a thread is three levels under its account and a mail on its
 * own is two. Bounded because the mirror never nests mail deeper than that.
 */
async function accountOf(ctx: ContainerContext, container: Container): Promise<Container | undefined> {
    let current: Container | undefined = container;
    for (let step = 0; step < 5 && current; step += 1) {
        if (current.type === "mail-account") {
            return current;
        }
        const parentId: string | null = current.parentId;
        current = parentId ? await ctx.containers.get(parentId) : undefined;
    }
    return undefined;
}

/** Forgets the remembered calendar. Exported for the tests, which must not share one between them. */
export function forgetCalendar(): void {
    chosenCalendar = undefined;
}

/**
 * Puts a detected event in a calendar and answers with the new container's id.
 *
 * `source` is the message: an event made from a mail keeps a way back to it, which is what makes
 * "why is this in my calendar" answerable three weeks later.
 */
export async function addToCalendar(
    ctx: ContainerContext,
    container: Container,
    detected: DetectedEvent
): Promise<string | undefined> {
    const create = await ctx.capabilities.get("calendar.createEvent");
    if (!create) {
        ctx.ui.toast("No calendar is installed", { kind: "warning" });
        return undefined;
    }
    const calendarId = await chooseCalendar(ctx, await accountOf(ctx, container));
    if (!calendarId) {
        return undefined;
    }
    try {
        const result = (await create.invoke({
            ...detected.fields,
            calendarId,
            title: detected.title,
            source: container.id
        })) as { containerId?: string };
        return result?.containerId;
    } catch (error) {
        ctx.ui.toast("Could not add this to the calendar", { kind: "error", description: String(error) });
        return undefined;
    }
}
