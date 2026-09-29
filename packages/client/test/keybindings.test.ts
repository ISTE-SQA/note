import {
    bindPluginCommands,
    bindings,
    doubleTapStepMs,
    formatKeys,
    installKeybindings,
    matchBinding,
    matchRelease,
    registerBinding,
    resetKeybindingState,
    shellOwnerId,
    typingGapMs,
    unregisterBindingsOf,
    type Keybinding,
    type KeyboardEventLike
} from "@/lib/keybindings";
import type { ShellCommand } from "@/state/commands";
import { computed, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The shell's global key layer (§2.4.4). The acceptance criterion for the milestone is that a
 * plugin's editor never swallows a global shortcut, and that has two halves: the listener is on the
 * capture phase and stops the event, and shell bindings beat plugin ones for the same chord. Both are
 * tested here against a hand-written target, because the vitest environment is `node` — there is no
 * window to dispatch a real `KeyboardEvent` at.
 *
 * The double-tap machine gets the most attention: it is the only piece with state across events, so
 * it is the only piece that can misfire on a key the user pressed for something else.
 */

/** A keydown, with the modifier flags a real one would carry. `at` is the event's timestamp. */
function press(key: string, options: Partial<KeyboardEventLike> & { at?: number } = {}): KeyboardEventLike {
    const { at, ...rest } = options;
    return {
        key,
        ctrlKey: false,
        metaKey: false,
        shiftKey: key === "Shift",
        altKey: false,
        repeat: false,
        timeStamp: at ?? 0,
        ...rest
    };
}

/** A keyup. A modifier coming up no longer carries its own flag, which is how a real one arrives. */
function release(key: string, options: Partial<KeyboardEventLike> & { at?: number } = {}): KeyboardEventLike {
    return press(key, { shiftKey: false, ...options });
}

function binding(overrides: Partial<Keybinding> & Pick<Keybinding, "id" | "keys">): Keybinding {
    return {
        label: overrides.id,
        ownerId: "shell",
        run: () => {},
        ...overrides
    };
}

beforeEach(() => {
    resetKeybindingState();
});

afterEach(() => {
    for (const registration of bindings.value) {
        unregisterBindingsOf(registration.ownerId);
    }
    resetKeybindingState();
});

describe("matchBinding", () => {
    const palette = binding({ id: "shell.palette", keys: "Mod+K" });

    it("resolves Mod to Meta on macOS and to Control everywhere else", () => {
        const withCtrl = press("k", { ctrlKey: true });
        const withMeta = press("k", { metaKey: true });

        expect(matchBinding(withCtrl, [palette], { mac: false })).toBe(palette);
        expect(matchBinding(withMeta, [palette], { mac: false })).toBeUndefined();

        expect(matchBinding(withMeta, [palette], { mac: true })).toBe(palette);
        expect(matchBinding(withCtrl, [palette], { mac: true })).toBeUndefined();
    });

    it("matches the key case-insensitively", () => {
        // Some layouts report the shifted character even when Shift is not what produced it.
        expect(matchBinding(press("K", { ctrlKey: true }), [palette], { mac: false })).toBe(palette);
    });

    it("does not match a chord that carries a modifier the binding did not ask for", () => {
        const shifted = press("K", { ctrlKey: true, shiftKey: true });
        expect(matchBinding(shifted, [palette], { mac: false })).toBeUndefined();

        const withShift = binding({ id: "shell.commands", keys: "Mod+Shift+P" });
        expect(matchBinding(press("P", { ctrlKey: true, shiftKey: true }), [withShift], { mac: false })).toBe(
            withShift
        );
        expect(matchBinding(press("p", { ctrlKey: true }), [withShift], { mac: false })).toBeUndefined();
    });

    it("falls back to the physical key when the layout rewrote the character", () => {
        // Alt+1 on a US mac layout arrives as "¡"; the key under the finger is still Digit1.
        const alt1 = binding({ id: "shell.viewGroup1", keys: "Alt+1" });
        expect(matchBinding(press("¡", { altKey: true, code: "Digit1" }), [alt1], { mac: true })).toBe(alt1);
        expect(matchBinding(press("¡", { altKey: true, code: "Digit2" }), [alt1], { mac: true })).toBeUndefined();
    });

    it("ignores auto-repeat, because a held key is one press", () => {
        expect(matchBinding(press("k", { ctrlKey: true, repeat: true }), [palette], { mac: false })).toBeUndefined();
    });

    it("skips a binding whose guard says no, and lets the next candidate have the key", () => {
        // The palette's real guard: signed out, Ctrl-K belongs to the browser (SearchPalette.vue).
        const signedOut = binding({ id: "shell.palette", keys: "Mod+K", when: () => false });
        expect(matchBinding(press("k", { ctrlKey: true }), [signedOut], { mac: false })).toBeUndefined();

        const other = binding({ id: "plugin.k", keys: "Mod+K", ownerId: "note.document" });
        expect(matchBinding(press("k", { ctrlKey: true }), [signedOut, other], { mac: false })).toBe(other);
    });

    it("treats a guard that throws as a no rather than firing on an unknown state", () => {
        const broken = binding({
            id: "plugin.broken",
            keys: "Mod+K",
            ownerId: "note.document",
            when: () => {
                throw new Error("no");
            }
        });
        expect(matchBinding(press("k", { ctrlKey: true }), [broken], { mac: false })).toBeUndefined();
    });

    it("gives the shell the chord even when a plugin claimed it first", () => {
        const plugin = binding({ id: "plugin.kill-line", keys: "Mod+K", ownerId: "note.document" });
        // Plugin first in the candidate list: precedence is the layer's rule, not the caller's.
        expect(matchBinding(press("k", { ctrlKey: true }), [plugin, palette], { mac: false })).toBe(palette);
    });
});

describe("double-tap Shift", () => {
    // The palette's second chord (§6.1). It was the agent's until the palette took it, and the
    // machine below is why the tap has a describe of its own: it is state, not a chord.
    const palette = binding({ id: "shell.palette.1", keys: "Shift Shift" });

    /** Feeds one event through whichever matcher its direction goes to, and says what fired. */
    function feed(direction: "down" | "up", key: string, at: number, options: Partial<KeyboardEventLike> = {}) {
        return direction === "down"
            ? matchBinding(press(key, { at, ...options }), [palette])
            : matchRelease(release(key, { at, ...options }), [palette]);
    }

    /** One tap of Shift: down at `at`, up 60ms later. What the release fired. */
    function tap(at: number, hold = 60) {
        expect(feed("down", "Shift", at)).toBeUndefined();
        return feed("up", "Shift", at + hold);
    }

    it("fires on the second release, not the second press", () => {
        expect(tap(0)).toBeUndefined();
        expect(feed("down", "Shift", 150)).toBeUndefined();
        expect(feed("up", "Shift", 210)).toBe(palette);
    });

    it("is a capital letter, not a palette, when the second Shift is for one", () => {
        // The misfire this machine was rewritten for: Shift let go a moment before the letter, then
        // pressed again for it. At the second press nothing can tell, and it used to fire there.
        expect(tap(0)).toBeUndefined();
        expect(feed("down", "Shift", 150)).toBeUndefined();
        expect(feed("down", "H", 200, { shiftKey: true })).toBeUndefined();
        expect(feed("up", "H", 240, { shiftKey: true })).toBeUndefined();
        expect(feed("up", "Shift", 260)).toBeUndefined();
    });

    it("does not fire again on a third tap", () => {
        tap(0);
        expect(tap(150)).toBe(palette);
        // The completed pair is consumed; the third tap starts a new pair.
        expect(tap(300)).toBeUndefined();
        expect(tap(450)).toBe(palette);
    });

    it("does not fire when the taps are too far apart", () => {
        tap(0);
        // 60ms held, then a gap of one step too many.
        expect(tap(60 + doubleTapStepMs + 1)).toBeUndefined();
    });

    it("does not count a Shift held for longer than a tap", () => {
        // Held while deciding, or while selecting with the arrows: that Shift was for something.
        expect(tap(0, doubleTapStepMs + 1)).toBeUndefined();
        expect(tap(doubleTapStepMs + 100)).toBeUndefined();
    });

    it("starts over from a tap that came too late, rather than dropping it", () => {
        tap(0);
        expect(tap(1000)).toBeUndefined();
        expect(tap(1150)).toBe(palette);
    });

    it("does not fire when another key was pressed in between", () => {
        // Shift+A, then Shift: the A is what the user was doing, and its Shift is not a tap.
        feed("down", "Shift", 0);
        feed("down", "a", 40, { shiftKey: true });
        feed("up", "a", 80, { shiftKey: true });
        feed("up", "Shift", 120);
        expect(tap(400)).toBeUndefined();
        // …and the tap that followed the A is a first tap, so the next one completes.
        expect(tap(550)).toBe(palette);
    });

    it("does not fire when a key typed before the first tap comes up during it", () => {
        // Rolling from a letter onto Shift: its release lands after the Shift went down, and that is
        // typing, as IntelliJ counts it — any other key's event ends the tap, up as well as down.
        feed("down", "e", 0);
        feed("down", "Shift", 200);
        feed("up", "e", 230);
        feed("up", "Shift", 330);
        expect(tap(420)).toBeUndefined();
    });

    it("does not count a Shift straight after typing", () => {
        feed("down", "o", 0);
        feed("up", "o", 50);
        // Inside the gap: the first press is not a tap, so the pair after it is only one tap.
        expect(tap(50 + typingGapMs - 10)).toBeUndefined();
        expect(tap(250)).toBeUndefined();
        // The tap that did count is the first of the next pair.
        expect(tap(400)).toBe(palette);
    });

    it("counts a Shift once the typing has paused", () => {
        feed("down", "o", 0);
        feed("up", "o", 50);
        tap(50 + typingGapMs);
        expect(tap(50 + typingGapMs + 150)).toBe(palette);
    });

    it("counts a Shift straight after Escape or Tab, which end the typing", () => {
        feed("down", "Escape", 0);
        feed("up", "Escape", 20);
        tap(40);
        expect(tap(190)).toBe(palette);
    });

    it("does not fire on auto-repeat of a held Shift", () => {
        expect(feed("down", "Shift", 0)).toBeUndefined();
        expect(feed("down", "Shift", 40, { repeat: true })).toBeUndefined();
        expect(feed("down", "Shift", 80, { repeat: true })).toBeUndefined();
        expect(feed("up", "Shift", 120)).toBeUndefined();
    });

    it("does not treat a modifier pressed on top of another one as a tap", () => {
        // Ctrl held, Shift pressed: a chord in progress, not the start of a double-tap.
        feed("down", "Shift", 0, { ctrlKey: true });
        feed("up", "Shift", 60, { ctrlKey: true });
        expect(tap(150)).toBeUndefined();
    });

    it("is not confused by a tap of a different modifier", () => {
        tap(0);
        feed("down", "Alt", 100, { shiftKey: false, altKey: true });
        feed("up", "Alt", 140, { shiftKey: false });
        expect(tap(200)).toBeUndefined();
    });

    it("forgets a half-finished tap when the window loses focus", () => {
        tap(0);
        resetKeybindingState();
        expect(tap(150)).toBeUndefined();
    });

    it("never fires a chord on a release", () => {
        const search = binding({ id: "shell.search", keys: "Mod+K" });
        expect(matchRelease(release("k", { ctrlKey: true }), [search], { mac: false })).toBeUndefined();
    });
});

describe("the registry", () => {
    it("lists what is registered, shell first, and drops it on dispose", () => {
        const disposePlugin = registerBinding(binding({ id: "plugin.a", keys: "Alt+A", ownerId: "note.document" }));
        registerBinding(binding({ id: "shell.palette", keys: "Mod+K" }));

        expect(bindings.value.map((entry) => entry.id)).toEqual(["shell.palette", "plugin.a"]);

        disposePlugin();
        expect(bindings.value.map((entry) => entry.id)).toEqual(["shell.palette"]);
    });

    it("replaces a binding registered twice under the same id", () => {
        registerBinding(binding({ id: "shell.palette.1", keys: "Shift Shift", label: "old" }));
        registerBinding(binding({ id: "shell.palette.1", keys: "Shift Shift", label: "new" }));

        expect(bindings.value).toHaveLength(1);
        expect(bindings.value[0]!.label).toBe("new");
    });

    it("does not let a replaced binding's disposer drop the live one", () => {
        const disposeOld = registerBinding(binding({ id: "shell.palette.1", keys: "Shift Shift", label: "old" }));
        registerBinding(binding({ id: "shell.palette.1", keys: "Shift Shift", label: "new" }));

        disposeOld();
        expect(bindings.value.map((entry) => entry.label)).toEqual(["new"]);
    });

    it("drops everything one owner registered", () => {
        registerBinding(binding({ id: "plugin.a", keys: "Alt+A", ownerId: "note.document" }));
        registerBinding(binding({ id: "plugin.b", keys: "Alt+B", ownerId: "note.document" }));
        registerBinding(binding({ id: "shell.palette", keys: "Mod+K" }));

        unregisterBindingsOf("note.document");
        expect(bindings.value.map((entry) => entry.id)).toEqual(["shell.palette"]);
    });
});

describe("plugin-declared key consumption", () => {
    function command(overrides: Partial<ShellCommand> & Pick<ShellCommand, "id">): ShellCommand {
        return {
            label: overrides.id,
            ownerId: "note.document",
            run: () => {},
            ...overrides
        };
    }

    it("binds every key a command declares and follows the list", async () => {
        const list = ref<ShellCommand[]>([command({ id: "insert-link", keys: ["Alt+L", "Mod+Shift+L"] })]);
        const stop = bindPluginCommands(computed(() => list.value));

        expect(bindings.value.map((entry) => entry.id)).toEqual([
            "command:note.document:insert-link",
            "command:note.document:insert-link:1"
        ]);

        list.value = [];
        await nextTick();
        expect(bindings.value).toHaveLength(0);

        stop();
    });

    it("registers nothing for the shell's own commands", () => {
        // They are bound in `shell-bindings.ts`, together with the `when` guard that keeps them off
        // the login view. A second, unguarded binding here would shadow nothing and fire everywhere.
        const list = ref<ShellCommand[]>([command({ id: "palette", ownerId: shellOwnerId, keys: ["Mod+K"] })]);
        const stop = bindPluginCommands(computed(() => list.value));

        expect(bindings.value).toHaveLength(0);
        stop();
    });

    it("registers nothing for a command with no keys", () => {
        const list = ref<ShellCommand[]>([command({ id: "no-keys" })]);
        const stop = bindPluginCommands(computed(() => list.value));

        expect(bindings.value).toHaveLength(0);
        stop();
    });

    it("runs the command the chord belongs to", () => {
        const ran: string[] = [];
        const list = ref<ShellCommand[]>([
            command({
                id: "insert-link",
                keys: ["Alt+L"],
                run: () => {
                    ran.push("insert-link");
                }
            })
        ]);
        const stop = bindPluginCommands(computed(() => list.value));

        const match = matchBinding(press("l", { altKey: true }), bindings.value, { mac: false });
        match?.run(press("l", { altKey: true }));
        expect(ran).toEqual(["insert-link"]);

        stop();
    });

    it("never lets a plugin command take a chord the shell claims", () => {
        const ran: string[] = [];
        const list = ref<ShellCommand[]>([
            command({
                id: "kill-line",
                keys: ["Mod+K"],
                run: () => {
                    ran.push("kill-line");
                }
            })
        ]);
        const stop = bindPluginCommands(computed(() => list.value));
        const palette = binding({ id: "shell.palette", keys: "Mod+K", run: () => ran.push("palette") });
        registerBinding(palette);

        const match = matchBinding(press("k", { ctrlKey: true }), bindings.value, { mac: false });
        expect(match).toBe(palette);
        match?.run(press("k", { ctrlKey: true }));
        expect(ran).toEqual(["palette"]);

        stop();
    });

    it("stops binding when disposed", async () => {
        const list = ref<ShellCommand[]>([command({ id: "insert-link", keys: ["Alt+L"] })]);
        const stop = bindPluginCommands(computed(() => list.value));
        stop();

        expect(bindings.value).toHaveLength(0);

        list.value = [command({ id: "another", keys: ["Alt+M"] })];
        await nextTick();
        expect(bindings.value).toHaveLength(0);
    });
});

/** Just enough of an `EventTarget` to see how the listener was attached. */
class FakeTarget implements EventTarget {
    readonly listeners: { type: string; listener: EventListener; capture: boolean }[] = [];

    addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown): void {
        this.listeners.push({
            type,
            listener: listener as EventListener,
            capture: options === true || (typeof options === "object" && options !== null && "capture" in options)
        });
    }

    removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
        const index = this.listeners.findIndex((entry) => entry.type === type && entry.listener === listener);
        if (index >= 0) {
            this.listeners.splice(index, 1);
        }
    }

    dispatchEvent(): boolean {
        return true;
    }

    /** Feeds the capture-phase `pointerdown` listener — a click, as far as the key layer is concerned. */
    pointerdown(): void {
        for (const entry of this.listeners.filter((candidate) => candidate.type === "pointerdown")) {
            entry.listener({} as unknown as Event);
        }
    }

    /** Feeds the capture-phase keydown listener the way the window would. */
    keydown(event: KeyboardEventLike): { defaultPrevented: boolean; propagationStopped: boolean } {
        return this.key("keydown", event);
    }

    /** And the keyup one, which is where a double-tap completes. */
    keyup(event: KeyboardEventLike): { defaultPrevented: boolean; propagationStopped: boolean } {
        return this.key("keyup", event);
    }

    private key(
        type: "keydown" | "keyup",
        event: KeyboardEventLike
    ): { defaultPrevented: boolean; propagationStopped: boolean } {
        const record = { defaultPrevented: false, propagationStopped: false };
        const dispatched = {
            ...event,
            preventDefault: () => {
                record.defaultPrevented = true;
            },
            stopPropagation: () => {
                record.propagationStopped = true;
            }
        };
        for (const entry of this.listeners.filter((candidate) => candidate.type === type)) {
            entry.listener(dispatched as unknown as Event);
        }
        return record;
    }
}

describe("installKeybindings", () => {
    it("listens on the capture phase, which is the whole point", () => {
        const target = new FakeTarget();
        const uninstall = installKeybindings(target);

        for (const type of ["keydown", "keyup"]) {
            expect(target.listeners.find((entry) => entry.type === type)?.capture).toBe(true);
        }

        uninstall();
        expect(target.listeners.filter((entry) => entry.type.startsWith("key"))).toHaveLength(0);
    });

    it("runs the binding and stops the event before a plugin's editor can see it", () => {
        const target = new FakeTarget();
        const uninstall = installKeybindings(target);
        const ran: string[] = [];
        registerBinding(binding({ id: "shell.palette.1", keys: "Shift Shift", run: () => ran.push("palette") }));

        expect(target.keydown(press("Shift", { at: 0 })).propagationStopped).toBe(false);
        expect(target.keyup(release("Shift", { at: 60 })).propagationStopped).toBe(false);
        expect(target.keydown(press("Shift", { at: 150 })).propagationStopped).toBe(false);
        expect(ran).toEqual([]);
        const second = target.keyup(release("Shift", { at: 210 }));

        expect(ran).toEqual(["palette"]);
        expect(second.defaultPrevented).toBe(true);
        expect(second.propagationStopped).toBe(true);

        uninstall();
    });

    it("does not read a Shift-click and the next Shift-click as a double-tap", () => {
        /*
         * The sidebar's range selection is Shift-click, Shift-click — two bare Shift taps well
         * inside the window, with a mouse press between them that the key layer cannot see. It
         * opened the command palette in the middle of selecting a run of rows, which is why the
         * pointer listener exists.
         */
        const target = new FakeTarget();
        const uninstall = installKeybindings(target);
        const ran: string[] = [];
        registerBinding(binding({ id: "shell.palette.1", keys: "Shift Shift", run: () => ran.push("palette") }));

        target.keydown(press("Shift", { at: 0 }));
        target.pointerdown();
        target.keyup(release("Shift", { at: 60 }));
        target.keydown(press("Shift", { at: 150 }));
        target.pointerdown();
        target.keyup(release("Shift", { at: 210 }));

        expect(ran).toEqual([]);

        // And the tap itself still works when it really is two taps.
        target.keydown(press("Shift", { at: 300 }));
        target.keyup(release("Shift", { at: 360 }));
        target.keydown(press("Shift", { at: 450 }));
        target.keyup(release("Shift", { at: 510 }));
        expect(ran).toEqual(["palette"]);

        uninstall();
    });

    it("leaves an unclaimed key alone", () => {
        const target = new FakeTarget();
        const uninstall = installKeybindings(target);
        registerBinding(binding({ id: "shell.palette", keys: "Mod+K" }));

        const result = target.keydown(press("j", { ctrlKey: true }));
        expect(result.defaultPrevented).toBe(false);
        expect(result.propagationStopped).toBe(false);

        uninstall();
    });

    it("does not let a throwing binding take the shell down", () => {
        const target = new FakeTarget();
        const uninstall = installKeybindings(target);
        registerBinding(
            binding({
                id: "shell.broken",
                keys: "Mod+K",
                run: () => {
                    throw new Error("boom");
                }
            })
        );

        // The key is still consumed: the shell claimed it, and handing a half-run shortcut on to a
        // plugin's editor would be worse than doing nothing.
        expect(() => target.keydown(press("k", { ctrlKey: true }))).not.toThrow();

        uninstall();
    });
});

describe("formatKeys", () => {
    it("writes a mac chord as symbols and everything else with names", () => {
        expect(formatKeys("Mod+K", { mac: true })).toBe("⌘K");
        expect(formatKeys("Mod+K", { mac: false })).toBe("Ctrl+K");
        expect(formatKeys("Mod+Shift+P", { mac: true })).toBe("⇧⌘P");
        expect(formatKeys("Mod+Shift+P", { mac: false })).toBe("Ctrl+Shift+P");
        expect(formatKeys("Alt+1", { mac: true })).toBe("⌥1");
        expect(formatKeys("Alt+1", { mac: false })).toBe("Alt+1");
    });

    it("writes a double-tap as the modifier, twice", () => {
        expect(formatKeys("Shift Shift", { mac: true })).toBe("⇧ ⇧");
        expect(formatKeys("Shift Shift", { mac: false })).toBe("Shift Shift");
    });

    it("names the keys that have no character", () => {
        expect(formatKeys("Mod+Escape", { mac: false })).toBe("Ctrl+Esc");
        expect(formatKeys("Alt+ArrowUp", { mac: false })).toBe("Alt+↑");
        expect(formatKeys("Mod+Enter", { mac: false })).toBe("Ctrl+Enter");
    });

    it("hands back a key string it cannot parse rather than a confident wrong label", () => {
        expect(formatKeys("Hyper+K", { mac: false })).toBe("Hyper+K");
        expect(formatKeys("Ctrl Alt Shift", { mac: false })).toBe("Ctrl Alt Shift");
        expect(formatKeys("", { mac: false })).toBe("");
    });
});
