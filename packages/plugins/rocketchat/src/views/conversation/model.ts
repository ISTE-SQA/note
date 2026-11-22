/**
 * What the parts of a conversation have in common (`Conversation.vue` and the modules beside it in
 * `conversation/`): the room's window as the view holds it, a transcript row, and the box a row's
 * actions write into.
 *
 * A module of its own so that every part can name these without importing another part.
 */
import type { AppendEmbedOptions } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import type { Ref, ShallowRef } from "vue";
import { continues, dayLabel, sameDay, type MessageInfo } from "../../lib/config";
import type { End, Stored } from "../../lib/window";

/**
 * The room on screen and the window of it in memory (ADR 0179), as the view's own refs — handed to
 * each part of the view rather than copied, so that there is one of each.
 */
export interface RoomWindow {
    ctx: ContainerContext;
    /** The room this is showing — the one handed down, or the container this view belongs to. */
    roomId: Readonly<Ref<string>>;
    /** The window, oldest first. */
    messages: ShallowRef<Stored[]>;
    /** The oldest message drawn, `undefined` when every message in the window is (`Conversation.vue`). */
    topDrawn: ShallowRef<string | undefined>;
    /** Whether the window reaches the room's newest message, and its oldest. */
    atNewest: Ref<boolean>;
    atOldest: Ref<boolean>;
    /** The room's newest page is being read. */
    loading: Ref<boolean>;
    /** What went wrong, said in the transcript. */
    failure: Ref<string>;
    /** A page of history is on its way; the reader is told, and a second request is not made. */
    paging: Ref<boolean>;
    /** Which end that page is being read from, so the reader is told at the right edge. */
    pagingEnd: Ref<End>;
}

/** A message as the transcript draws it, with what it needs to know about the one above it. */
export interface Entry {
    container: Container;
    info: MessageInfo;
    run: boolean;
    /** The divider above this message, on the first message of each day. */
    day: string;
}

/**
 * Rows in order as the template's entries: each marked as continuing the one above it (`run`), and
 * carrying the day's divider where a new day begins.
 */
export function asEntries(rows: Stored[]): Entry[] {
    return rows.map((entry, index) => ({
        container: entry.container,
        info: entry.info,
        run: continues(rows[index - 1]?.info, entry.info),
        day: index === 0 || !sameDay(rows[index - 1]!.info.at, entry.info.at) ? dayLabel(entry.info.at) : ""
    }));
}

/** What the view asks of a `Composer` it holds — the room's box, or the thread's. */
export interface ComposerBox {
    accept(containerId: string, mode: "embed" | "link", options?: AppendEmbedOptions): Promise<void>;
    acceptFiles(files: File[]): Promise<void>;
    startCorrection(containerId: string): Promise<void>;
    focus(): Promise<void>;
    take(draftId: string): Promise<void>;
}
