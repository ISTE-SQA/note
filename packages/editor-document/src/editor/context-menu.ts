import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { FRAGMENT_MIME, readFragment } from "@note/editor-model";
import type { IconName } from "./icons.js";
import { openMenu } from "./menu.js";

/**
 * The editor's own right-click menu: cut, copy, paste (§7.1).
 *
 * The browser's menu is replaced rather than extended because the two are not the same list — its
 * entries are about a text field ("Check spelling while typing", "Writing direction") — and because
 * an application with a designed menu everywhere else should not answer a right-click with the
 * system one in the middle of its editor.
 *
 * The three commands are deliberately not reimplemented:
 *
 * - **cut and copy** go through `document.execCommand`, which fires the editor's own `copy`/`cut`
 *   handlers (`clipboard.ts`) and therefore writes all three flavours, `application/x-note-fragment`
 *   included. The async clipboard API cannot: it refuses MIME types outside its small allowed set, so
 *   a copy made through it would lose the fidelity ADR 0001 exists to give.
 * - **paste** has to use the async API — nothing else can *read* the clipboard without a paste event
 *   — and reads `text/html` alongside `text/plain` so the inbound conversion is the same one a
 *   Ctrl-V goes through. For a copy made inside Note, `text/plain` is already the markdown source.
 */

interface Command {
    id: string;
    label: string;
    icon: IconName;
    /** Shown greyed rather than hidden, so the menu is the same shape every time it opens. */
    enabled(view: EditorView): boolean;
    run(view: EditorView): void | Promise<void>;
}

const COMMANDS: Command[] = [
    {
        id: "cut",
        label: "Cut",
        icon: "scissors",
        enabled: (view) => !view.state.readOnly && !view.state.selection.main.empty,
        run: () => void document.execCommand("cut")
    },
    {
        id: "copy",
        label: "Copy",
        icon: "copy",
        enabled: (view) => !view.state.selection.main.empty,
        run: () => void document.execCommand("copy")
    },
    {
        id: "paste",
        label: "Paste",
        icon: "clipboard",
        enabled: (view) => !view.state.readOnly,
        run: paste
    }
];

async function paste(view: EditorView): Promise<void> {
    const flavours: Record<string, string> = {};
    try {
        for (const item of await navigator.clipboard.read()) {
            for (const type of [FRAGMENT_MIME, "text/html", "text/plain"]) {
                if (item.types.includes(type)) {
                    flavours[type] = await (await item.getType(type)).text();
                }
            }
        }
    } catch {
        // Denied, or a browser without the async clipboard: fall back to text, and to nothing if the
        // permission covers neither. A menu item that silently does nothing is bad; one that throws
        // into the console is worse.
        try {
            flavours["text/plain"] = await navigator.clipboard.readText();
        } catch {
            return;
        }
    }
    const source = readFragment(flavours);
    if (source === null) {
        return;
    }
    view.dispatch(view.state.replaceSelection(source), { scrollIntoView: true });
    view.focus();
}

export function contextMenu(): Extension {
    return EditorView.domEventHandlers({
        contextmenu(event, view) {
            // Inside an embedded container the menu belongs to whatever is embedded there — a table's
            // cell is not this document's text — and `ignoreEvent` has already kept the widget's own
            // events away from the editor. This is the case of a right-click that reached us anyway.
            if (event.target instanceof Element && event.target.closest(".cm-note-embed")) {
                return false;
            }
            event.preventDefault();
            openMenu(
                view.dom,
                event.clientX,
                event.clientY,
                COMMANDS.map((command) => ({
                    label: command.label,
                    icon: command.icon,
                    disabled: !command.enabled(view),
                    run: () => command.run(view)
                }))
            );
            return true;
        }
    });
}
