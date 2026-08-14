import { text } from "./config.js";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The mail half of `mail → calendar` (`Note.md` §7.6, §2.5): noticing that a message is about a
 * date, and offering to put it in a calendar.
 *
 * **Nothing here knows what iCalendar is.** Reading an invitation is the calendar's business, so
 * this module finds the *bytes* — an attachment whose content type says `text/calendar`, or the
 * message body — and hands them to `calendar.readInvitation`. Two consequences, both deliberate:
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
    /** Whether this came from a real invitation or from a date spotted in the prose. */
    source: "invitation" | "text";
}

interface ReadResult {
    events: { title?: string; label?: string; fields?: Record<string, unknown> }[];
}

/** Attachments a mail carries that are calendar invitations rather than files to open. */
export function invitationAttachments(children: readonly Container[]): Container[] {
    return children.filter((child) => {
        const contentType = text(child, "contentType").toLowerCase();
        return contentType.startsWith("text/calendar") || child.title.toLowerCase().endsWith(".ics");
    });
}

/**
 * What this message looks like it is about, or nothing.
 *
 * `body` is the mirrored markdown, which is what the platform stores and therefore the one form of
 * the message that is always there — an HTML-only mail has been converted by the time it is a
 * container.
 */
export async function detectEvent(
    ctx: ContainerContext,
    container: Container,
    children: readonly Container[],
    body: string
): Promise<DetectedEvent | undefined> {
    const calendar = await ctx.capabilities.get("calendar.readInvitation");
    if (!calendar) {
        return undefined;
    }

    let ics = "";
    for (const attachment of invitationAttachments(children)) {
        const blobId = text(attachment, "blobId");
        if (!blobId) {
            continue;
        }
        try {
            const bytes = await ctx.blobs.bytes(blobId, attachment.id);
            ics = new TextDecoder().decode(bytes);
            break;
        } catch (error) {
            // An attachment that cannot be read is not a reason to stop looking at the body.
            ctx.log.debug("could not read a calendar attachment", { error: String(error) });
        }
    }

    try {
        const result = (await calendar.invoke({ ics, text: body.slice(0, 4000) })) as ReadResult;
        const first = result?.events?.[0];
        if (!first?.fields) {
            return undefined;
        }
        return {
            // An invitation names itself; a date found in prose does not, so the subject is the
            // best title there is — it is what the reader would have typed anyway.
            title: first.title?.trim() || container.title || "Event",
            label: first.label ?? "",
            fields: first.fields,
            source: ics ? "invitation" : "text"
        };
    } catch (error) {
        ctx.log.warn("the calendar could not read this message", { error: String(error) });
        return undefined;
    }
}

/**
 * Which calendar an invitation goes into, asked once per browser session.
 *
 * There is no "default calendar" setting, and this is why: a plugin's settings are instance-wide
 * (§2.3) while a calendar is a container that may be shared, renamed or deleted, so the setting
 * would be a container id in a text field that goes stale silently. The shell's own picker knows the
 * tree and the user's permissions, which is exactly the question being asked — and remembering the
 * answer for the session means filing a morning's invitations costs one choice, not five.
 */
let chosenCalendar: string | undefined;

export async function chooseCalendar(ctx: ContainerContext): Promise<string | undefined> {
    if (chosenCalendar) {
        return chosenCalendar;
    }
    const picked = await ctx.ui.pickContainer({ title: "Which calendar?", types: ["calendar"] });
    if (picked) {
        chosenCalendar = picked;
    }
    return picked ?? undefined;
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
    const calendarId = await chooseCalendar(ctx);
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
