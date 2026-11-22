/**
 * What may be done to a message: the right-click menu and the ⋯ button's, the sheet a long press opens
 * on a phone instead, and the one action that needs nothing else in the view — copying the text.
 *
 * A module of its own because it is one list of actions drawn three ways, and which actions it offers
 * depends only on the message and on who is reading it.
 */
import { openMenu, type MenuItem } from "@note/editor-document";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { copyText as writeToClipboard } from "@note/ui/lib/clipboard";
import { ref, type ComputedRef, type Ref } from "vue";
import { editable, isMine, speakerName, type EditPolicy, type SheetReactions } from "../../lib/config";
import type { ComposerBox, Entry } from "./model";

/** The actions a long press opened, while they are up. See `MessageSheet`. */
type Sheet =
    | {
          items: MenuItem[];
          title: string;
          reactions?: SheetReactions;
          onClose?: () => void;
      }
    | undefined;

/** Where a menu was asked for, and by what (`MessageRow`'s `menu` event). */
interface MenuAt {
    x: number;
    y: number;
    above?: number;
    onClose?: () => void;
    touch?: boolean;
    reactions?: SheetReactions;
}

/** What the menu needs from the view: who is reading, what the server allows, and what each item does. */
interface MenuParts {
    ctx: ContainerContext;
    view: Readonly<Ref<HTMLElement | null>>;
    self: ComputedRef<string>;
    selfId: ComputedRef<string>;
    policy: ComputedRef<EditPolicy>;
    siteUrl: ComputedRef<string>;
    canDiscuss: ComputedRef<boolean>;
    /** The box beside the message that was clicked: in the thread panel that is the thread's own. */
    box(where: "room" | "thread"): ComposerBox | null;
    quote(container: Container, where: "room" | "thread"): Promise<void>;
    openThread(container: Container): Promise<void>;
    startDiscussion(from?: Entry): void;
    startForward(entry: Entry): void;
    bodyOf(container: Container): string;
}

/** What {@link useMessageMenu} hands the view. */
interface MessageMenu {
    sheet: Ref<Sheet>;
    openMessageMenu(entry: Entry, at: MenuAt, where: "room" | "thread"): void;
    closeSheet(): void;
}

/** The menu over the messages of one view, doing what `parts` says each item does. */
export function useMessageMenu(parts: MenuParts): MessageMenu {
    const sheet = ref<Sheet>();
    return {
        sheet,
        openMessageMenu: (entry, at, where) => openMessageMenu(parts, sheet, entry, at, where),
        closeSheet: () => {
            sheet.value?.onClose?.();
            sheet.value = undefined;
        }
    };
}

/**
 * The actions one message offers — edit (on our own), quote, thread, discussion, forward and copy —
 * for the transcript (`room`) or the thread panel (`thread`), whose composer the edit and quote go to.
 */
function messageMenuItems(parts: MenuParts, entry: Entry, where: "room" | "thread"): MenuItem[] {
    const { ctx, self, selfId, policy, siteUrl, canDiscuss } = parts;
    // The box beside the message that was clicked: in the thread panel that is the thread's own.
    const box = parts.box(where);
    const mine = isMine(entry.info, self.value, selfId.value);
    const items: MenuItem[] = [];
    if (mine) {
        items.push({
            label: "Edit",
            icon: "pencil",
            // The clock is read here, at the click, for the same reason `correctable` is a function:
            // the window closes while the room is open, and an item decided earlier lies about now.
            disabled:
                ctx.permission.value === "view" ||
                !editable(entry.info, policy.value, self.value, Date.now(), selfId.value),
            run: () => void box?.startCorrection(entry.container.id)
        });
    }
    items.push({ label: "Quote", icon: "quote", run: () => void parts.quote(entry.container, where) });
    if (where === "room") {
        items.push({
            label: entry.info.replyCount > 0 ? "Open the thread" : "Reply in a thread",
            icon: "message",
            run: () => void parts.openThread(entry.container)
        });
        // A thread and a discussion are the two ways a tangent leaves a message, and they are next to
        // each other here because that is the choice being made: stay in this room, or take it out of
        // it. RocketChat refuses the second inside a discussion, so it is not offered there.
        if (canDiscuss.value) {
            items.push({
                label: "Start a discussion",
                icon: "messages-square",
                run: () => parts.startDiscussion(entry)
            });
        }
    }
    // To another room on this server, as RocketChat's own "Forward message" does. Not for a row that
    // has no upstream id yet: there is nothing for the quote to point at until it has been posted. Nor
    // before the server has said what it calls itself, without which the quote posts as a bare link.
    if (entry.info.messageId && siteUrl.value) {
        items.push({ label: "Forward", icon: "forward", run: () => parts.startForward(entry) });
    }
    items.push({ label: "Copy the text", icon: "copy", run: () => void copyText(parts, entry.container) });
    return items;
}

function openMessageMenu(
    parts: MenuParts,
    sheet: Ref<Sheet>,
    entry: Entry,
    at: MenuAt,
    where: "room" | "thread"
): void {
    const root = parts.view.value;
    if (!root) {
        return;
    }
    const items = messageMenuItems(parts, entry, where);
    /**
     * A finger gets the same actions from the bottom edge instead (`MessageSheet`). A menu at the
     * point where it was touched is under the hand that opened it, is sized for a mouse, and — on the
     * last message in a room, which is the one anybody acts on — opens over the composer. The sheet
     * is the shape a phone uses for exactly this, and it is the same `items` either way.
     */
    if (at.touch) {
        sheet.value = {
            items,
            title: speakerName(entry.info) || "Message",
            reactions: at.reactions,
            onClose: at.onClose
        };
        return;
    }
    // `above` and `onClose` come from the ⋯ button and not from a right-click: a menu opened at the
    // pointer has nothing at that point to keep clear of, and no bar waiting to be told it has gone.
    openMenu(root, at.x, at.y, items, { above: at.above, onClose: at.onClose });
}

/**
 * The message's markdown, on the clipboard.
 *
 * What is copied is the text the mirror stored rather than the rendered HTML: this is "give me what
 * they said", and pasting it into a document should be the words and not a piece of somebody's
 * transcript.
 */
async function copyText(parts: MenuParts, container: Container): Promise<void> {
    const body = parts.bodyOf(container);
    if (!body) {
        return;
    }
    if (!(await writeToClipboard(body))) {
        // The one failure worth a word: a browser that refuses the clipboard leaves no other sign.
        parts.ctx.ui.toast("The clipboard would not take it", { kind: "error" });
    }
}
