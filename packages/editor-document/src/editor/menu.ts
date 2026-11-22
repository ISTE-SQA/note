import { showIcon, type IconName } from "./icons.js";

/**
 * The little menu the editor draws for itself, and the one place that draws it.
 *
 * There are two callers — the right-click menu (`context-menu.ts`) and the ⋯ button on a block embed
 * (`widgets.ts`) — and they have to be the same object on screen: same padding, same hover, same
 * dismissal, and never two of them open at once. That last part is the reason this is a module with
 * state rather than a builder function. The two menus are opened by unrelated code paths, so "close
 * whatever is open" cannot be a promise each of them keeps to itself.
 *
 * It is deliberately not a reka-ui `DropdownMenu`, which is what the shell uses everywhere else. This
 * package has no Vue in its editor half — it is CodeMirror extensions and plain DOM, mounted inside
 * the host's shadow root — and reaching for a component library here would make the editor core
 * depend on the shell's.
 */

export interface MenuItem {
    label: string;
    icon: IconName;
    /** Shown greyed rather than hidden, so the menu is the same shape every time it opens. */
    disabled?: boolean;
    /**
     * A heading above this item — "Send as" — rather than an item of its own.
     *
     * The menu is a flat list of buttons and this is what makes a group of mutually exclusive choices
     * legible in one: without it, four formats sit under Remove looking like four more commands.
     */
    section?: string;
    /**
     * One of a set, and this is the one. Drawn with a tick in place of its icon, so the menu says
     * what the current answer is rather than only offering to change it.
     */
    checked?: boolean;
    run(): void | Promise<void>;
}

let dismiss: (() => void) | undefined;

/** Closes the editor's menu, whichever caller opened it. Safe when none is open. */
export function closeMenu(): void {
    dismiss?.();
    dismiss = undefined;
}

/** Where the menu may not go, and what to tell when it has gone. See {@link openMenu}. */
export interface MenuPlacement {
    /**
     * The viewport `y` the menu's **bottom** goes to when it has to open upwards, instead of the
     * point it was asked for.
     *
     * A menu opened from a *pointer* flips about the pointer, which is right: there is nothing there
     * to cover. A menu opened from a **button** flips about the point below that button, so it lands
     * on top of the button and on whatever bar the button is in — which is what the ⋯ on a chat
     * message near the bottom of a room did to the hover toolbar it lives in.
     */
    above?: number;
    /** Called when the menu goes, however it goes: an item, a click outside, Escape, another menu. */
    onClose?: () => void;
}

/** One item's button: its icon or tick, its label, and a click that closes the menu and runs it. */
function menuButton(item: MenuItem): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-note-menu-item";
    button.setAttribute("role", item.checked === undefined ? "menuitem" : "menuitemradio");
    if (item.checked !== undefined) {
        button.setAttribute("aria-checked", String(item.checked));
    }
    button.disabled = item.disabled === true;

    const icon = document.createElement("span");
    icon.className = "cm-note-menu-icon";
    showIcon(icon, item.checked === true ? "check" : item.icon, "");
    icon.removeAttribute("aria-label");
    // A tick means "this is the one"; an unticked sibling gets a blank of the same width rather
    // than its own icon, because a column of different icons is a column nobody can scan for the
    // tick that is the whole point of the group.
    if (item.checked === false) {
        icon.replaceChildren();
    }
    const label = document.createElement("span");
    label.textContent = item.label;
    button.append(icon, label);

    // The selection has to survive the click that acts on it, so nothing here takes focus.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
        closeMenu();
        void item.run();
    });
    return button;
}

/**
 * Moves a mounted menu back inside its parent's `box` — upwards (to end at `above`, a viewport `y`,
 * when given) if it hangs off the bottom, leftwards if it hangs off the right.
 */
function keepInside(menu: HTMLElement, box: DOMRect, above: number | undefined): void {
    if (menu.offsetTop + menu.offsetHeight > box.height) {
        // Clear of whatever it was opened from, when the caller named it. `above` is in viewport
        // coordinates like `x` and `y`, so it is put into the parent's frame the same way.
        const floor = above === undefined ? menu.offsetTop : above - box.top;
        menu.style.top = `${Math.max(0, floor - menu.offsetHeight)}px`;
    }
    const overflowX = menu.offsetLeft + menu.offsetWidth - box.width;
    if (overflowX > 0) {
        menu.style.left = `${Math.max(0, menu.offsetLeft - overflowX - 4)}px`;
    }
}

/**
 * Opens a menu inside `parent`, at a point given in **viewport** coordinates — which is what both
 * callers have: one has a mouse event, the other a button's `getBoundingClientRect`.
 *
 * `parent` should be the editor's own element. It is positioned rather than the scroller on purpose:
 * a menu that scrolls with the text would go under the pane's edge, and it is dismissed by the next
 * mousedown anyway.
 */
export function openMenu(
    parent: HTMLElement,
    x: number,
    y: number,
    items: MenuItem[],
    placement: MenuPlacement = {}
): void {
    closeMenu();

    const menu = document.createElement("div");
    menu.className = "cm-note-menu";
    menu.setAttribute("role", "menu");

    let section: string | undefined;
    for (const item of items) {
        if (item.section !== undefined && item.section !== section) {
            section = item.section;
            const heading = document.createElement("div");
            heading.className = "cm-note-menu-section";
            heading.textContent = section;
            menu.appendChild(heading);
        }

        menu.appendChild(menuButton(item));
    }

    const box = parent.getBoundingClientRect();
    menu.style.left = `${x - box.left}px`;
    menu.style.top = `${y - box.top}px`;
    parent.appendChild(menu);

    // Measured after mounting, then nudged back inside: a menu opened near the bottom of the pane
    // would otherwise hang off it, and the editor is the scrolling element, so it cannot be seen.
    keepInside(menu, box, placement.above);

    /**
     * `composedPath`, and the menu did not work without it.
     *
     * This listener is on the document and the menu is inside the editor's shadow root, so by the
     * time a mousedown on one of these very buttons reaches here its `target` has been retargeted to
     * the shadow host — an element the menu does not contain. The menu therefore dismissed itself on
     * the way *down* to its own item, in the capture phase, and the item was detached before the
     * click that would have run it ever fired. Every entry on the editor's right-click menu was dead
     * for exactly this reason: cut, copy and paste opened, closed, and did nothing.
     *
     * The composed path is the real one, shadow roots and all, and the menu is on it whenever the
     * click was inside it.
     */
    const onPointer = (event: Event): void => {
        if (!event.composedPath().includes(menu)) {
            closeMenu();
        }
    };
    const onKey = (event: KeyboardEvent): void => {
        if (event.key === "Escape") {
            closeMenu();
        }
    };
    // Captured, and on the document: a click anywhere — including inside another shadow root — closes
    // it, which is what every other menu in the product does.
    document.addEventListener("mousedown", onPointer, true);
    document.addEventListener("keydown", onKey, true);
    dismiss = () => {
        document.removeEventListener("mousedown", onPointer, true);
        document.removeEventListener("keydown", onKey, true);
        menu.remove();
        placement.onClose?.();
    };
}
