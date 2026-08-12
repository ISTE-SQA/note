import { bindPluginCommands, installKeybindings, registerBinding, shellOwnerId } from "@/lib/keybindings";
import { authStatus } from "@/state/auth";
import { createCommandRegistry } from "@/state/commands";
import { closeActiveTab, createViewGroup } from "@/state/layout";
import { centreOpen } from "@/state/notifications";
import { paletteOpen } from "@/state/search";
import { openSettings } from "@/state/settings";
import { openAgent } from "@/state/agent";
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

interface ShellAction {
    id: string;
    label: string;
    /** Every chord that runs it. The first is the one the palette shows. */
    keys: [string, ...string[]];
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
        /**
         * §6.1's agent shortcut: double-tap Shift, IntelliJ style.
         *
         * It opens and focuses, and never closes — unlike the rail's button, which is a door and
         * toggles like one. Somebody who taps Shift twice wants to type a question; answering that
         * by closing the panel they were looking at would be the wrong half of a toggle.
         */
        id: "agent",
        label: "Open the agent",
        keys: ["Shift Shift"],
        run: () => void openAgent()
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
        label: "New view group",
        keys: ["Alt+N"],
        run: () => void createViewGroup({ activate: true })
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
                    when: signedIn,
                    run: () => void action.run()
                })
            );
        });
        disposers.push(
            shellCommands.register({
                id: action.id,
                label: action.label,
                keys: [action.keys[0]],
                run: action.run
            })
        );
    }

    return () => {
        for (const dispose of disposers) {
            dispose();
        }
    };
}
