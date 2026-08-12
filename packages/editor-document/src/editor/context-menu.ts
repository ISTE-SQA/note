import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { FRAGMENT_MIME, readFragment } from "@note/editor-model";
import { showIcon, type IconName } from "./icons.js";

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
            open(view, event.clientX, event.clientY);
            return true;
        }
    });
}

function open(view: EditorView, x: number, y: number): void {
    close(view);

    const menu = document.createElement("div");
    menu.className = "cm-note-menu";
    menu.setAttribute("role", "menu");

    for (const command of COMMANDS) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "cm-note-menu-item";
        item.setAttribute("role", "menuitem");
        const enabled = command.enabled(view);
        item.disabled = !enabled;

        const icon = document.createElement("span");
        icon.className = "cm-note-menu-icon";
        showIcon(icon, command.icon, "");
        icon.removeAttribute("aria-label");
        const label = document.createElement("span");
        label.textContent = command.label;
        item.append(icon, label);

        // The selection has to survive the click that acts on it, so nothing here takes focus.
        item.addEventListener("mousedown", (event) => event.preventDefault());
        item.addEventListener("click", () => {
            close(view);
            void command.run(view);
        });
        menu.appendChild(item);
    }

    const box = view.dom.getBoundingClientRect();
    menu.style.left = `${x - box.left}px`;
    menu.style.top = `${y - box.top}px`;
    view.dom.appendChild(menu);

    // Measured after mounting, then nudged back inside: a menu opened near the bottom of the pane
    // would otherwise hang off it, and the editor is the scrolling element, so it cannot be seen.
    const overflowY = menu.offsetTop + menu.offsetHeight - box.height;
    if (overflowY > 0) {
        menu.style.top = `${Math.max(0, menu.offsetTop - menu.offsetHeight)}px`;
    }
    const overflowX = menu.offsetLeft + menu.offsetWidth - box.width;
    if (overflowX > 0) {
        menu.style.left = `${Math.max(0, menu.offsetLeft - overflowX - 4)}px`;
    }

    const dismiss = (event: Event): void => {
        if (!menu.contains(event.target as Node)) {
            close(view);
        }
    };
    const onKey = (event: KeyboardEvent): void => {
        if (event.key === "Escape") {
            close(view);
        }
    };
    // Captured, and on the document: a click anywhere — including inside another shadow root — closes
    // it, which is what every other menu in the product does.
    document.addEventListener("mousedown", dismiss, true);
    document.addEventListener("keydown", onKey, true);
    openMenus.set(view, () => {
        document.removeEventListener("mousedown", dismiss, true);
        document.removeEventListener("keydown", onKey, true);
        menu.remove();
    });
}

/** One menu per editor, closed before another opens and when the editor goes away. */
const openMenus = new WeakMap<EditorView, () => void>();

function close(view: EditorView): void {
    openMenus.get(view)?.();
    openMenus.delete(view);
}
