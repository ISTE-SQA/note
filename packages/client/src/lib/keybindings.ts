import { logger } from "@/lib/logger";
import { commands as shellCommands, type ShellCommand } from "@/state/commands";
import { computed, shallowReactive, watch, type ComputedRef } from "vue";

/**
 * The shell's global keybinding layer (Note.md §2.4.4, PLAN Milestone 5.3).
 *
 * One `keydown` listener, on the window, on the **capture phase** — and a `keyup` one beside it, which
 * only the double-tap reads (see {@link advanceTapState}). That is the whole point of the
 * module: a container view is mounted inside a shadow root and its editor binds keys itself —
 * CodeMirror takes Ctrl-K — so a bubbling listener would never see the key at all. Capture means the
 * shell gets first refusal on its own shortcuts, and a match stops propagation so the plugin does not
 * also act on it. A plugin's editor can therefore never swallow a global shortcut.
 *
 * The matcher is kept separate from the listener, and works over a {@link KeyboardEventLike} rather
 * than a `KeyboardEvent`, because the unit tests run in the `node` environment where there is no DOM
 * at all. `installKeybindings` is the only part of this file that knows what a window is, and even it
 * takes the target as an argument.
 *
 * Nothing here knows what any binding *does*. The shell registers `shell.palette`, `shell.agent` and
 * the rest itself; plugins get theirs from the commands they register.
 */

/** The shape the matcher needs. A real `KeyboardEvent` satisfies it. */
export interface KeyboardEventLike {
    key: string;
    /** Physical key, when the platform gave us one. Used to rescue `Alt+1` on layouts that remap it. */
    code?: string;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    repeat: boolean;
    /** `DOMHighResTimeStamp`, used to time double-taps. Falls back to the wall clock when absent. */
    timeStamp?: number;
}

export interface Keybinding {
    /** Unique. Registering the same id twice replaces the earlier binding. */
    id: string;
    /** `"Mod+K"`, `"Mod+Shift+P"`, `"Shift Shift"`, `"Alt+1"`. See {@link parseKeys}. */
    keys: string;
    /** Shown in settings and in the palette. */
    label: string;
    /** `"shell"` for the shell's own bindings, otherwise the plugin's id. Decides precedence. */
    ownerId: string;
    /** Checked before the binding is considered a match; a `false` guard lets the next candidate have it. */
    when?: () => boolean;
    run(event: KeyboardEventLike): void;
}

/** The owner whose bindings win every conflict. */
export const shellOwnerId = "shell";

/**
 * The longest each step of a double-tap may take — press, release, press, release, each within this
 * of the one before. IntelliJ's number (`ModifierKeyDoubleClickHandler`), and so also the longest a
 * tap may be held: a Shift held longer than this was held for something.
 */
export const doubleTapStepMs = 300;

/**
 * How soon after typing a modifier press stops counting as a tap. IntelliJ's number too: a Shift that
 * lands this close behind a letter is the typist reaching for the next capital, not a shortcut.
 */
export const typingGapMs = 100;

/** Lets a caller — a test, mostly — say which platform to resolve `Mod` and the labels for. */
export interface PlatformOptions {
    mac?: boolean;
}

/**
 * Shallow on purpose: a deep `reactive` map hands back a proxy of every binding, and then a disposer
 * can no longer tell whether the entry it stored is still the entry it registered.
 */
const registered = shallowReactive(new Map<string, Keybinding>());

/**
 * Everything registered, in the order the matcher considers it: the shell first, then plugins in
 * registration order. The settings list renders this, so what it shows is also what would win.
 */
export const bindings: ComputedRef<Keybinding[]> = computed(() => byPrecedence([...registered.values()]));

/** Registers a binding and hands back its disposer. */
export function registerBinding(binding: Keybinding): () => void {
    if (registered.has(binding.id)) {
        // Replacing rather than refusing: a hot-reloaded plugin or a remounted shell view registering
        // again should end up with one live binding, not a dead one shadowing the new one.
        logger.warn("keybinding re-registered", binding.id);
    }
    if (!parseKeys(binding.keys)) {
        logger.warn("keybinding has unparsable keys", binding.id, binding.keys);
    }
    registered.set(binding.id, binding);
    return () => {
        // Only if it is still ours: a later registration under the same id owns the slot now.
        if (registered.get(binding.id) === binding) {
            registered.delete(binding.id);
        }
    };
}

/** Drops everything an owner registered. Called when a plugin is unloaded, upgraded or disabled. */
export function unregisterBindingsOf(ownerId: string): void {
    for (const [id, binding] of registered) {
        if (binding.ownerId === ownerId) {
            registered.delete(id);
        }
    }
}

/**
 * Keeps a binding per key a command declares (§2.4.4's "plugins declare the keys they consume").
 *
 * The commands are the plugin's own registrations, so the bindings carry the plugin's `ownerId` and
 * are therefore matched only after every shell binding: if a plugin claims `Mod+K`, the palette still
 * opens and the plugin's command does not run.
 *
 * Returns a disposer that stops watching and drops the bindings it made.
 */
export function bindPluginCommands(source: ComputedRef<ShellCommand[]> = shellCommands): () => void {
    let disposers: (() => void)[] = [];

    function clear(): void {
        for (const dispose of disposers) {
            dispose();
        }
        disposers = [];
    }

    const stop = watch(
        source,
        (list) => {
            // Rebuilt wholesale rather than diffed: the list changes when a plugin loads or unloads,
            // which is rare, and a diff here would be a second place for a stale binding to hide.
            clear();
            for (const command of list) {
                if (command.ownerId === shellOwnerId) {
                    // The shell binds its own actions in `shell-bindings.ts`, with a `when` guard the
                    // palette entry has no way to carry. Binding them a second time from here gave
                    // every shell shortcut a twin — dead weight in the settings list, and a live
                    // unguarded copy that fired on the login page, where there is no shell at all.
                    continue;
                }
                (command.keys ?? []).forEach((keys, index) => {
                    disposers.push(
                        registerBinding({
                            id: `command:${command.ownerId}:${command.id}${index > 0 ? `:${index}` : ""}`,
                            keys,
                            label: command.label,
                            ownerId: command.ownerId,
                            run: () => {
                                void runCommand(command);
                            }
                        })
                    );
                });
            }
        },
        { immediate: true }
    );

    return () => {
        stop();
        clear();
    };
}

async function runCommand(command: ShellCommand): Promise<void> {
    try {
        await command.run();
    } catch (error) {
        // A plugin's command throwing must not take the shell's key handling with it.
        logger.warn("command shortcut failed", command.ownerId, command.id, error);
    }
}

/**
 * Attaches the listeners. `target` is injectable so the tests can hand it something that is not a
 * window; nothing else about the shell's behaviour changes with it.
 */
export function installKeybindings(target: EventTarget = window): () => void {
    function onKeydown(event: Event): void {
        const keyEvent = event as KeyboardEvent;
        if (typeof keyEvent.key !== "string") {
            return;
        }
        fire(keyEvent, matchBinding(keyEvent, bindings.value));
    }

    /** The second release of a double-tap, which is the only thing a key coming up can fire. */
    function onKeyup(event: Event): void {
        const keyEvent = event as KeyboardEvent;
        if (typeof keyEvent.key !== "string") {
            return;
        }
        fire(keyEvent, matchRelease(keyEvent, bindings.value));
    }

    function fire(keyEvent: KeyboardEvent, binding: Keybinding | undefined): void {
        if (!binding) {
            return;
        }
        // Both, always: `preventDefault` stops the browser's own Ctrl-K, `stopPropagation` stops the
        // plugin's editor further down from ever being offered the key.
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        try {
            binding.run(keyEvent);
        } catch (error) {
            logger.warn("keybinding failed", binding.id, error);
        }
    }

    function onBlur(): void {
        // A half-finished double-tap must not survive the user leaving the window and coming back.
        resetKeybindingState();
    }

    /**
     * **A mouse press ends a half-finished double-tap**, for the same reason a keypress does: a
     * modifier held while something else happens is a chord, not a tap.
     *
     * {@link advanceTapState}'s second rule already says this about the keyboard, and the state machine
     * cannot see the mouse — so Shift-clicking two rows in the sidebar, which is one range selection
     * and the most ordinary Shift gesture there is, was two bare Shift taps inside the window and
     * opened the command palette. Nothing about the click reached the machine to say otherwise.
     *
     * `pointerdown` rather than `mousedown` so a pen or a touch counts, and on capture so a handler
     * that stops the event does not also decide what the keyboard layer knows.
     */
    function onPointerDown(): void {
        resetKeybindingState();
    }

    target.addEventListener("keydown", onKeydown, true);
    target.addEventListener("keyup", onKeyup, true);
    target.addEventListener("pointerdown", onPointerDown, true);
    target.addEventListener("blur", onBlur);

    return () => {
        target.removeEventListener("keydown", onKeydown, true);
        target.removeEventListener("keyup", onKeyup, true);
        target.removeEventListener("pointerdown", onPointerDown, true);
        target.removeEventListener("blur", onBlur);
    };
}

/**
 * The chord this keydown fires, if any. Shell bindings are considered before every other owner's,
 * whatever order the candidates arrive in, and a binding whose `when` says no is skipped so a
 * lower-precedence candidate can still have the key.
 *
 * Never a double-tap: that fires on the release ({@link matchRelease}). Not free of side effects
 * either — this is where the double-tap state machine sees the press, so every keydown the layer sees
 * must be passed through here exactly once.
 */
export function matchBinding(
    event: KeyboardEventLike,
    candidates: Keybinding[],
    options: PlatformOptions = {}
): Keybinding | undefined {
    if (event.repeat) {
        // Auto-repeat is one long press. Every global shortcut is an action — open the palette, close
        // the tab — and repeating those while a key is held is never what was meant.
        return undefined;
    }

    const mac = options.mac ?? isMacPlatform();
    advanceTapState(event, "down");
    return firstAllowed(candidates, (parsed) => parsed.kind === "chord" && chordMatches(parsed, event, mac));
}

/**
 * The double-tap this keyup completes, if any — and, like {@link matchBinding}, the state machine's
 * view of the release, so every keyup must be passed through here exactly once.
 */
export function matchRelease(
    event: KeyboardEventLike,
    candidates: Keybinding[],
    options: PlatformOptions = {}
): Keybinding | undefined {
    const doubleTapped = advanceTapState(event, "up");
    if (doubleTapped === undefined) {
        return undefined;
    }
    const mac = options.mac ?? isMacPlatform();
    return firstAllowed(
        candidates,
        (parsed) => parsed.kind === "doubleTap" && doubleTapped === modifierKeyName(parsed.modifier, mac)
    );
}

function firstAllowed(candidates: Keybinding[], hits: (parsed: ParsedKeys) => boolean): Keybinding | undefined {
    for (const binding of byPrecedence(candidates)) {
        const parsed = parseKeys(binding.keys);
        if (parsed && hits(parsed) && allowed(binding)) {
            return binding;
        }
    }
    return undefined;
}

function allowed(binding: Keybinding): boolean {
    try {
        return binding.when?.() ?? true;
    } catch (error) {
        // A guard that throws is not a licence to fire a global shortcut on an unknown state.
        logger.warn("keybinding guard failed", binding.id, error);
        return false;
    }
}

/** Shell first, then everyone else in registration order. `sort` is stable, so ties keep that order. */
function byPrecedence(candidates: Keybinding[]): Keybinding[] {
    return [...candidates].sort((a, b) => rank(a) - rank(b));
}

function rank(binding: Keybinding): number {
    return binding.ownerId === shellOwnerId ? 0 : 1;
}

/* -------------------------------------------------------------------------- */
/* Double-tap                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * How far a double-tap has got: the modifier, which of its four steps was the last, and when.
 * `undefined` between taps.
 */
let tap: { key: string; step: "firstDown" | "firstUp" | "secondDown"; at: number } | undefined;

/** When a key that is not a modifier last went down or came up — the typing a tap must not follow. */
let typedAt: number | undefined;

/** Forgets a half-finished double-tap. The installer calls it on blur; tests call it between cases. */
export function resetKeybindingState(): void {
    tap = undefined;
    typedAt = undefined;
}

/**
 * The IntelliJ double-tap (`ModifierKeyDoubleClickHandler`): **press, release, press, release**, and
 * it fires on the second release.
 *
 * It used to fire on the second *press*, and that is the misfire somebody writing prose kept hitting:
 * Shift pressed for a capital and let go a moment too early, then pressed again for the capital — and
 * the palette was open before the letter arrived, because nothing at the second keydown can know a
 * letter is coming. On the release it can: a key pressed while the second Shift was down has already
 * cancelled the tap, so "Shift, Shift+H" is a capital H and never a palette. The palette appears when
 * the key comes up rather than when it goes down, a difference of a tap's length.
 *
 * The rules, IntelliJ's but for one detail in the first:
 *
 * 1. **Every step within {@link doubleTapStepMs} of the last.** That bounds the gap between the taps
 *    and also how long each is held — a Shift held while deciding, or while selecting with the
 *    arrows, is not a tap. A step too late starts over, as a first press if it is one — IntelliJ
 *    drops that press and waits for the next, which makes "Shift … Shift Shift" need a fourth.
 * 2. **Anything else cancels it.** Any other key, pressed *or released*: the letter typed just before
 *    the first Shift and let go after it is typing, and so is a modifier pressed on top of another,
 *    which is a chord in progress. A mouse press does too, from the installer (`onPointerDown`).
 * 3. **Not straight after typing.** A modifier event within {@link typingGapMs} of another key does
 *    not count, because that is the hand moving on to the next word. Escape and Tab are exempt: they
 *    end what was being typed rather than continuing it.
 *
 * Auto-repeat never gets here — {@link matchBinding} drops repeats before calling — and a held key is
 * refused by rule 1 anyway. Returns the modifier on the release that completes a double-tap.
 */
function advanceTapState(event: KeyboardEventLike, phase: "down" | "up"): string | undefined {
    const at = event.timeStamp ?? Date.now();
    const own = modifierFlag(event.key);
    if (!own) {
        tap = undefined;
        typedAt = event.key === "Escape" || event.key === "Tab" ? undefined : at;
        return undefined;
    }
    if (heldOtherModifier(event, own)) {
        tap = undefined;
        return undefined;
    }
    if (typedAt !== undefined) {
        // Asked once, of the first modifier event after the typing, as IntelliJ asks it.
        const since = at - typedAt;
        typedAt = undefined;
        if (since >= 0 && since < typingGapMs) {
            tap = undefined;
            return undefined;
        }
    }
    if (tap && (tap.key !== event.key || at < tap.at || at - tap.at > doubleTapStepMs)) {
        tap = undefined;
    }

    if (phase === "down") {
        tap =
            tap?.step === "firstUp"
                ? { key: event.key, step: "secondDown", at }
                : tap
                  ? undefined
                  : { key: event.key, step: "firstDown", at };
        return undefined;
    }
    if (tap?.step === "firstDown") {
        tap = { key: event.key, step: "firstUp", at };
        return undefined;
    }
    const completed = tap?.step === "secondDown";
    tap = undefined;
    return completed ? event.key : undefined;
}

type ModifierFlag = "ctrlKey" | "altKey" | "shiftKey" | "metaKey";

const modifierFlags: Record<string, ModifierFlag> = {
    Control: "ctrlKey",
    Alt: "altKey",
    Shift: "shiftKey",
    Meta: "metaKey"
};

/** The event flag a modifier key press raises itself, or `undefined` if this is not a modifier key. */
function modifierFlag(key: string): ModifierFlag | undefined {
    return modifierFlags[key];
}

function heldOtherModifier(event: KeyboardEventLike, own: ModifierFlag): boolean {
    return (["ctrlKey", "altKey", "shiftKey", "metaKey"] as const).some((flag) => flag !== own && event[flag]);
}

/* -------------------------------------------------------------------------- */
/* Key strings                                                                */
/* -------------------------------------------------------------------------- */

export type ModifierToken = "Mod" | "Control" | "Alt" | "Shift" | "Meta";

export interface Chord {
    kind: "chord";
    modifiers: ModifierToken[];
    /** As written, for the label. */
    key: string;
    /** Lowercased, for matching. */
    lower: string;
}

export interface DoubleTap {
    kind: "doubleTap";
    modifier: ModifierToken;
}

export type ParsedKeys = Chord | DoubleTap;

const modifierTokens: Record<string, ModifierToken> = {
    mod: "Mod",
    ctrl: "Control",
    control: "Control",
    alt: "Alt",
    option: "Alt",
    opt: "Alt",
    shift: "Shift",
    meta: "Meta",
    cmd: "Meta",
    command: "Meta",
    super: "Meta",
    win: "Meta"
};

const parsedCache = new Map<string, ParsedKeys | undefined>();

/**
 * `"Mod+Shift+P"` → a chord; `"Shift Shift"` → a double-tap. Space separates taps, `+` separates a
 * chord's parts. Anything else — an empty string, three taps, two different modifiers in sequence —
 * is not a key string this layer can honour, and parses to `undefined` rather than to something that
 * silently never fires.
 */
export function parseKeys(keys: string): ParsedKeys | undefined {
    if (parsedCache.has(keys)) {
        return parsedCache.get(keys);
    }
    const parsed = parseUncached(keys);
    parsedCache.set(keys, parsed);
    return parsed;
}

function parseUncached(keys: string): ParsedKeys | undefined {
    const taps = keys.trim().split(/\s+/).filter(Boolean);
    if (taps.length === 2 && taps[0]!.toLowerCase() === taps[1]!.toLowerCase()) {
        const modifier = modifierTokens[taps[0]!.toLowerCase()];
        return modifier ? { kind: "doubleTap", modifier } : undefined;
    }
    if (taps.length !== 1) {
        return undefined;
    }

    const parts = taps[0]!.split("+").filter(Boolean);
    const key = parts.pop();
    if (!key) {
        return undefined;
    }
    const modifiers: ModifierToken[] = [];
    for (const part of parts) {
        const modifier = modifierTokens[part.toLowerCase()];
        if (!modifier) {
            return undefined;
        }
        modifiers.push(modifier);
    }
    // `"Shift"` on its own is a chord whose key is a modifier; the press raises that flag itself, so
    // it has to be required rather than forbidden.
    const own = modifierTokens[key.toLowerCase()];
    if (own && !modifiers.includes(own)) {
        modifiers.push(own);
    }
    return { kind: "chord", modifiers, key, lower: key.toLowerCase() };
}

function chordMatches(chord: Chord, event: KeyboardEventLike, mac: boolean): boolean {
    const required = new Set(chord.modifiers.map((modifier) => modifierFlagOf(modifier, mac)));
    for (const flag of ["ctrlKey", "altKey", "shiftKey", "metaKey"] as const) {
        if (event[flag] !== required.has(flag)) {
            return false;
        }
    }
    return keyMatches(chord, event);
}

/**
 * `event.key` compared case-insensitively — a bare `k` and a shifted `K` are the same chord, and
 * whether Shift is part of it was already settled by the modifier flags. `event.code` is the fallback
 * for the case where the layout or the platform rewrote the character: Alt+1 arrives as `¡` on a US
 * mac layout, but the physical key is still `Digit1`.
 */
function keyMatches(chord: Chord, event: KeyboardEventLike): boolean {
    if (event.key.toLowerCase() === chord.lower) {
        return true;
    }
    if (chord.lower === "space" && event.key === " ") {
        return true;
    }
    if (chord.lower === "esc" && event.key.toLowerCase() === "escape") {
        return true;
    }
    if (!event.code || chord.lower.length !== 1) {
        return false;
    }
    if (chord.lower >= "a" && chord.lower <= "z") {
        return event.code === `Key${chord.lower.toUpperCase()}`;
    }
    if (chord.lower >= "0" && chord.lower <= "9") {
        return event.code === `Digit${chord.lower}`;
    }
    return false;
}

/** `Mod` is Meta on macOS and Control everywhere else. Nothing else about a chord is platform-dependent. */
function modifierFlagOf(modifier: ModifierToken, mac: boolean): ModifierFlag {
    switch (modifier) {
        case "Mod":
            return mac ? "metaKey" : "ctrlKey";
        case "Control":
            return "ctrlKey";
        case "Alt":
            return "altKey";
        case "Shift":
            return "shiftKey";
        case "Meta":
            return "metaKey";
    }
}

/** The `KeyboardEvent.key` value a modifier press carries. */
function modifierKeyName(modifier: ModifierToken, mac: boolean): string {
    switch (modifier) {
        case "Mod":
            return mac ? "Meta" : "Control";
        default:
            return modifier;
    }
}

/* -------------------------------------------------------------------------- */
/* Labels                                                                     */
/* -------------------------------------------------------------------------- */

const macSymbols: Record<ModifierFlag, string> = {
    ctrlKey: "⌃",
    altKey: "⌥",
    shiftKey: "⇧",
    metaKey: "⌘"
};

const names: Record<ModifierFlag, string> = {
    ctrlKey: "Ctrl",
    altKey: "Alt",
    shiftKey: "Shift",
    metaKey: "Meta"
};

/** Apple's order, which is also a readable order on Windows and Linux. */
const displayOrder: ModifierFlag[] = ["ctrlKey", "altKey", "shiftKey", "metaKey"];

const keyLabels: Record<string, string> = {
    escape: "Esc",
    esc: "Esc",
    arrowup: "↑",
    arrowdown: "↓",
    arrowleft: "←",
    arrowright: "→",
    " ": "Space"
};

/**
 * `"Mod+K"` → `"⌘K"` on macOS, `"Ctrl+K"` elsewhere; `"Shift Shift"` → `"⇧ ⇧"` / `"Shift Shift"`.
 * A key string this module cannot parse is handed back untouched — better a raw string in the
 * settings list than a confident wrong label.
 */
export function formatKeys(keys: string, options: PlatformOptions = {}): string {
    const mac = options.mac ?? isMacPlatform();
    const parsed = parseKeys(keys);
    if (!parsed) {
        return keys;
    }
    if (parsed.kind === "doubleTap") {
        const tap = formatModifier(modifierFlagOf(parsed.modifier, mac), mac);
        return `${tap} ${tap}`;
    }

    const flags = new Set(parsed.modifiers.map((modifier) => modifierFlagOf(modifier, mac)));
    const parts = displayOrder.filter((flag) => flags.has(flag)).map((flag) => formatModifier(flag, mac));
    // A chord whose key *is* a modifier would otherwise print it twice.
    if (!modifierTokens[parsed.lower]) {
        parts.push(keyLabel(parsed));
    }
    // Mac shortcuts are written as one run of symbols; everywhere else the separator is what makes
    // "Ctrl+Shift+P" readable at all.
    return parts.join(mac ? "" : "+");
}

function formatModifier(flag: ModifierFlag, mac: boolean): string {
    return mac ? macSymbols[flag] : names[flag];
}

function keyLabel(chord: Chord): string {
    return keyLabels[chord.lower] ?? (chord.key.length === 1 ? chord.key.toUpperCase() : chord.key);
}

function isMacPlatform(): boolean {
    // `navigator.platform` is deprecated but is what the rest of the shell already reads, and the
    // alternatives are either behind a permissions prompt or a user-agent string.
    return typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
}
