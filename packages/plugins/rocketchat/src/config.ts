import type { Container } from "@note/protocol";

/** What the mirror writes on each container, read back in the browser. Missing is never an error. */

export interface MessageInfo {
    messageId: string;
    at: string;
    authorId: string;
    authorName: string;
    hasFile: boolean;
}

function config(container: Container): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

export function readMessage(container: Container): MessageInfo {
    const raw = config(container);
    return {
        messageId: typeof raw.messageId === "string" ? raw.messageId : "",
        at: typeof raw.at === "string" ? raw.at : "",
        authorId: typeof raw.authorId === "string" ? raw.authorId : "",
        authorName: typeof raw.authorName === "string" ? raw.authorName : "",
        hasFile: raw.hasFile === true
    };
}

/**
 * A time as a chat shows it: the clock for today, the date and the clock before that. A conversation
 * is read in order, so the date only has to appear where the day changes.
 */
export function whenLabel(iso: string): string {
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime())) {
        return "";
    }
    const today = new Date().toDateString() === date.toDateString();
    return today
        ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
        : date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Whether two consecutive messages should be shown as one run: same person, within five minutes. */
export function continues(previous: MessageInfo | undefined, current: MessageInfo): boolean {
    if (!previous || previous.authorId !== current.authorId) {
        return false;
    }
    const gap = Date.parse(current.at) - Date.parse(previous.at);
    return Number.isFinite(gap) && gap >= 0 && gap < 5 * 60_000;
}
