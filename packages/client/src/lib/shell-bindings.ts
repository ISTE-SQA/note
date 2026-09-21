import { bindPluginCommands, installKeybindings, registerBinding, shellOwnerId } from "@/lib/keybindings";
import { focusedRow, focusRow } from "@/components/sidebar/state";
import { authStatus } from "@/state/auth";
import { createCommandRegistry } from "@/state/commands";
import { activeContainerId, activeTabId, closeActiveTab, goBack, goForward, newWorkspacePage } from "@/state/layout";
import { canGoBack, canGoForward } from "@/state/tab-history";
import { containersById } from "@/state/containers";
import { toggleContainerSearch } from "@/state/container-search";
import { tabViewKey } from "@/state/view-state";
import { centreOpen } from "@/state/notifications";
import { paletteOpen } from "@/state/search";
import { openSettings } from "@/state/settings";
import { toggleSidebar } from "@/state/shell";
import { openStartPage } from "@/state/start";
import { bringBack, canRedo, canUndo, take, type UndoOutcome } from "@/state/undo";

/**
 * What the shell itself binds, and what it puts in the palette (Note.md §6.1, §6.4, PLAN 5.3).
 *
 * Kept out of `ShellView.vue` because it is a list of decisions rather than a piece of layout, and
 * because every entry is two things at once: a keyboard shortcut and a palette command. Registering
 * them together is what keeps the palette's shortcut hints honest — there is one source for both.
 *
 * **Which chords are available is a smaller set than it looks.** A browser shortcut that the page
 * cannot cancel is not ours to take, however natural it feels: `Mod+W` closes the browser tab and
 * `Mod+Shift+N` opens a private window, and neither is stopped by `preventDefault`. So the two
 * shell actions that would want them — close tab, new view group — sit on `Alt`, which nothing in a
 * browser claims. `Mod+B`, `Mod+K` and `Mod+,` are safe and are the shortcuts people already have in
 * their fingers from VS Code.
 *
 * An action may name **more than one chord**, which is how the browser's own reservations are handled
 * without giving up the obvious key. `Mod+T` is what a hand reaches for to open a tab, and a browser
 * tab never delivers it — but an installed app window and the desktop shell (ADR 0002) do, and there
 * it is the right key. So it is bound as well as `Alt+T`, and the palette advertises the one that
 * works everywhere: a hint that does nothing on the machine reading it is worse than no hint.
 */

const shellCommands = createCommandRegistry(shellOwnerId);

/** Only while there is a session: these are all shell actions, and the login view has no shell. */
const signedIn = () => authStatus.value === "authenticated";

/** The view `Ctrl+F` would search, or nothing — an empty pane, the start page, a plugin's own view. */
function searchTarget(): { tabId: string; containerId: string } | undefined {
    const tabId = activeTabId.value;
    const containerId = activeContainerId.value;
    if (!tabId || !containerId) {
        return undefined;
    }
    // A link is a second name for something that lives elsewhere (§2.3), and `ContainerHost` mounts
    // what it points at — so the panel beside it must search the same subtree the pane is showing.
    const resolved = containersById.get(containerId)?.linkTo ?? containerId;
    return { tabId, containerId: resolved };
}

/**
 * Puts the keyboard back on whatever the step was about.
 *
 * **This is what makes pressing Ctrl-Z twice work.** Undoing a rename moves the row — the level is
 * sorted by title — and moving a DOM node blurs what was focused inside it, so without this the
 * second press finds no focused row and the chord stops being the tree's halfway through a sequence
 * somebody is still in the middle of.
 */
async function stepped(step: Promise<UndoOutcome>): Promise<void> {
    await focusRow((await step).entry?.subject);
}

/** Whether the caret is somewhere text is being written, through however many shadow roots. */
function typingInText(): boolean {
    let node: Element | null = document.activeElement;
    while (node?.shadowRoot?.activeElement) {
        node = node.shadowRoot.activeElement;
    }
    return (
        node instanceof HTMLElement &&
        (node.isContentEditable || node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement)
    );
}

interface ShellAction {
    id: string;
    label: string;
    /** Every chord that runs it. The first is the one the palette shows. */
    keys: [string, ...string[]];
    /** Narrows when the chord applies, on top of "there is a session". A `false` leaves the key alone. */
    when?(): boolean;
    /**
     * Whether it also appears in the command palette. Defaults to true.
     *
     * The one exception so far is finding inside a container, which needs one to be open: a palette
     * has no way to hide an entry that does not apply right now, and an entry that does nothing when
     * chosen is worse than one that is only in the keyboard settings.
     */
    inPalette?: boolean;
    run(): void | Promise<void>;
}

const actions: ShellAction[] = [
    {
        /**
         * **Double-tap Shift as well as `Mod+K`** — the shortcut for "open something, now".
         *
         * It is IntelliJ's, and it is bound to IntelliJ's action: *Search Everywhere*, which is what
         * this palette is. The chord costs nothing to reach for, and that is the point — a door you
         * open twenty times an hour should not need a modifier held down.
         *
         * The tap used to open the **agent** (§6.1), and it cannot do both: the shell's bindings are
         * matched before any plugin's, so registering it here would leave the chat plugin's
         * registration alive and dead at the same time. The agent's chord moved to `Alt+A` rather
         * than being left to lose silently. Its floating button is untouched, and that is still the
         * door the spec cares about; the shortcut was only ever the quick way to the same place.
         *
         * `Mod+K` stays first, because the palette shows `keys[0]` and a hint has to be a chord that
         * every reader can see written down. "Shift Shift" is in the keyboard settings beside it.
         */
        id: "palette",
        label: "Search everything",
        keys: ["Mod+K", "Shift Shift"],
        run: () => {
            paletteOpen.value = !paletteOpen.value;
        }
    },
    {
        /**
         * The filtered search, which is the start page rather than a view of its own — so this opens
         * a tab in the pane you are in, next to what you were reading, and closes like any other.
         */
        id: "search",
        label: "Search with filters",
        keys: ["Mod+Shift+F"],
        run: () => openStartPage()
    },
    {
        /**
         * **Find inside what is open** (ADR 0059) — the panel beside the container, not a bar over it.
         *
         * `Mod+F` — the find key on every platform, and deliberately not the other two search
         * chords, because both of those are questions about the whole instance: `Mod+K` is
         * the palette and `Mod+Shift+F` is the filtered view. This one is about the thing you are
         * reading, which is what the key means in every other application a person uses.
         *
         * The browser's own find-in-page is what is being taken, and taking it is the point: the shell
         * cannot let the browser search a shadow root's worth of virtualised list and call it an
         * answer. There is **no exemption list** any more — `file` was on one while the PDF reader
         * bound this chord itself, and that reader is a search provider now (ADR 0059), so every
         * container type comes through here.
         */
        id: "findInContainer",
        label: "Find in this container",
        keys: ["Mod+F"],
        when: () => searchTarget() !== undefined,
        inPalette: false,
        run: () => {
            const target = searchTarget();
            if (target) {
                toggleContainerSearch(tabViewKey(target.tabId), target.containerId);
            }
        }
    },
    {
        /**
         * A new tab is the start page, so this is the same action the "+" in the strip performs.
         *
         * `Mod+T` is the chord people mean, and it is bound — but a browser tab keeps it for itself
         * and never delivers the event, so `Alt+T` is here too and is the one the palette shows. In
         * an installed window, where `Mod+T` does arrive, both work.
         */
        id: "newTab",
        label: "New tab",
        keys: ["Alt+T", "Mod+T"],
        run: () => openStartPage()
    },
    {
        id: "toggleSidebar",
        label: "Show or hide the sidebar",
        keys: ["Mod+B"],
        run: () => toggleSidebar()
    },
    {
        id: "notifications",
        label: "Notifications",
        keys: ["Alt+B"],
        run: () => {
            centreOpen.value = !centreOpen.value;
        }
    },
    {
        id: "newViewGroup",
        label: "New workspace",
        keys: ["Alt+N"],
        run: () => newWorkspacePage()
    },
    {
        id: "closeTab",
        label: "Close the current tab",
        keys: ["Alt+W"],
        run: () => closeActiveTab()
    },
    {
        /**
         * Back in the tab in front (`state/tab-history.ts`) — the browser's chord for the browser's
         * gesture, and the browser's own back would only leave the application, since the shell
         * replaces the URL rather than pushing one.
         *
         * Not while the caret is in text: on a Mac `Alt+←` is "a word to the left", which a person
         * writing a mail wants far more often than they want to leave it.
         */
        id: "goBack",
        label: "Go back",
        keys: ["Alt+ArrowLeft"],
        when: () => canGoBack(activeTabId.value) && !typingInText(),
        run: () => void goBack()
    },
    {
        id: "goForward",
        label: "Go forward",
        keys: ["Alt+ArrowRight"],
        when: () => canGoForward(activeTabId.value) && !typingInText(),
        run: () => void goForward()
    },
    {
        id: "settings",
        label: "Settings",
        keys: ["Mod+,"],
        run: () => openSettings()
    },
    {
        /**
         * **Delete, on the row the sidebar has the focus on** (§6.2) — the key every file tree in the
         * world binds, and the one gesture the tree offered only through a right-click.
         *
         * It is guarded by the *focused row* rather than by "the sidebar has the focus somewhere", and
         * that is the whole safety of a bare key on a capture-phase listener: while a document's
         * editor, a chat composer or a rename box holds the caret there is no focused row, the guard
         * says no, and the key travels on to whatever was going to handle it. `ContainerRow` decides
         * what it will offer — nothing mirrored, nothing without `edit` — so this end never has to
         * restate the rule and cannot drift from the context menu's version of it.
         *
         * `Mod+Backspace` as well, for the mac: a laptop keyboard there has no Del key at all, so
         * without the second chord the action is one an entire platform cannot reach. It is the chord
         * that platform already uses for exactly this, in Finder and in VS Code.
         *
         * Not in the palette, for the same reason as Find: choosing it there would have moved the
         * focus out of the tree on the way to the entry, and an entry that can only ever do nothing is
         * worse than one that lives in the keyboard settings alone.
         */
        id: "deleteContainer",
        label: "Delete the container in the sidebar",
        keys: ["Delete", "Mod+Backspace"],
        when: () => focusedRow.value?.canDelete() ?? false,
        inPalette: false,
        run: () => focusedRow.value?.remove()
    },
    {
        /**
         * **`Mod+Z` in the tree takes back the last thing done to the tree**, and the guard is the
         * whole safety of putting it on a capture-phase listener: this layer stops propagation on a
         * match, so an unguarded `Mod+Z` would take Ctrl-Z away from every editor in the product.
         *
         * A focused row is the same test `Delete` above already uses, and it reads out loud: while a
         * document's editor, a chat composer or a rename box holds the caret there is no focused row,
         * the guard says no, and the key travels on to whoever was going to handle it. `canUndo` is
         * the second half — with an empty stack the key is not ours either, so a window that has
         * changed nothing yet never swallows one.
         *
         * Not in the palette: choosing it there would move the focus out of the tree on the way to
         * the entry. The toast a delete or a drag raises is where this is discovered, and it carries
         * its own button.
         */
        id: "undo",
        label: "Take back the last change to the tree",
        keys: ["Mod+Z"],
        when: () => focusedRow.value !== undefined && canUndo.value,
        inPalette: false,
        run: () => stepped(take())
    },
    {
        /** The same, the other way. Both chords the editor binds, so the two halves agree. */
        id: "redo",
        label: "Put back the last change to the tree",
        keys: ["Mod+Shift+Z", "Mod+Y"],
        when: () => focusedRow.value !== undefined && canRedo.value,
        inPalette: false,
        run: () => stepped(bringBack())
    }
];

/**
 * Installs the capture-phase listener, the shell's own bindings, their palette entries, and the bridge
 * that gives plugin-declared command keys their (lower-priority) bindings. Returns one disposer.
 */
export function installShellBindings(): () => void {
    const disposers = [installKeybindings(), bindPluginCommands()];

    for (const action of actions) {
        // One binding per chord — the id has to differ, since a binding id is the slot it occupies.
        action.keys.forEach((keys, index) => {
            disposers.push(
                registerBinding({
                    id: index === 0 ? `shell.${action.id}` : `shell.${action.id}.${index}`,
                    keys,
                    label: action.label,
                    ownerId: shellOwnerId,
                    when: () => signedIn() && (action.when?.() ?? true),
                    run: () => void action.run()
                })
            );
        });
        if (action.inPalette !== false) {
            disposers.push(
                shellCommands.register({
                    id: action.id,
                    label: action.label,
                    keys: [action.keys[0]],
                    run: action.run
                })
            );
        }
    }

    return () => {
        for (const dispose of disposers) {
            dispose();
        }
    };
}
