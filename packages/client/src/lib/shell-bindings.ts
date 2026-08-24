import { bindPluginCommands, installKeybindings, registerBinding, shellOwnerId } from "@/lib/keybindings";
import { authStatus } from "@/state/auth";
import { createCommandRegistry } from "@/state/commands";
import { activeContainerId, activeTabId, closeActiveTab, newWorkspacePage } from "@/state/layout";
import { containersById } from "@/state/containers";
import { toggleContainerSearch } from "@/state/container-search";
import { tabViewKey } from "@/state/view-state";
import { centreOpen } from "@/state/notifications";
import { paletteOpen } from "@/state/search";
import { openSettings } from "@/state/settings";
import { toggleSidebar } from "@/state/shell";
import { openStartPage } from "@/state/start";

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

/**
 * Types whose own view still binds `Ctrl+F` for itself, and which the shell therefore leaves alone.
 *
 * `PdfViewer` counts every hit in a document that is nowhere near the DOM, boxes each one over the
 * page and steps between them — an answer the shell's index cannot give, because the index holds one
 * row per container and would say "this file matched" once. It becomes a search provider in phase 6
 * of `docs/proposals/search-in-every-container.md` and this list goes with it.
 *
 * It has to be a list here rather than a refusal there. `installKeybindings` listens on the capture
 * phase, so a chord the shell claims never reaches a plugin at all; the only way for the reader to
 * keep the key is for the shell not to match on it, which is what the `when` guard below does.
 */
const findsForItself = new Set(["file"]);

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
    if (findsForItself.has(containersById.get(resolved)?.type ?? "")) {
        return undefined;
    }
    return { tabId, containerId: resolved };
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
        id: "palette",
        label: "Search everything",
        keys: ["Mod+K"],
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
         * cannot let the browser search a shadow root's worth of virtualised list and call it an answer.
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
        id: "settings",
        label: "Settings",
        keys: ["Mod+,"],
        run: () => openSettings()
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
