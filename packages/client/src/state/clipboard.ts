import { canContain, isCopyable, isReferencable } from "@/state/container-types";
import {
    containersById,
    copy as copyContainer,
    link as linkContainer,
    move as moveContainer
} from "@/state/containers";
import { computed, ref, type ComputedRef } from "vue";

/**
 * The sidebar's clipboard: one container, held until it is pasted (Note.md §6.2).
 *
 * It is a **container clipboard, not the system one**. Cutting a directory does not put anything on
 * the operating system's clipboard, and pasting here does not read it: what is being moved is a place
 * in a tree, and there is no text form of that which another application could do anything with. Ctrl
 * and the menu do the same thing here, and nothing crosses the boundary in either direction.
 *
 * What a paste *does* comes from the containment rules and from the type, not from the gesture:
 *
 * - **cut** moves the container, and only where the destination will hold it;
 * - **copy** duplicates it, and only if its type says it may be (`copyable`);
 * - **paste as link** leaves a second name for it, and only if its type may be linked to
 *   (`referencable`) and the destination takes links.
 *
 * Each is offered as disabled rather than hidden when it does not apply, because a menu whose items
 * move around is a menu you have to read every time.
 */

export type ClipboardMode = "cut" | "copy";

interface Held {
    containerId: string;
    mode: ClipboardMode;
}

const held = ref<Held | undefined>(undefined);

/** What the sidebar's container clipboard holds and how, or `undefined` when it is empty. */
export const clipboard: ComputedRef<Held | undefined> = computed(() => held.value);

/** The title of what is held, for the menu item to name it. Empty when the clipboard is. */
export const clipboardTitle: ComputedRef<string> = computed(() => {
    const id = held.value?.containerId;
    const container = id ? containersById.get(id) : undefined;
    if (!container) {
        return "";
    }
    const target = container.linkTo ? containersById.get(container.linkTo) : undefined;
    return (target ?? container).title || "Untitled";
});

/** Holds a container to be moved by the next paste, replacing whatever was held. */
export function cut(containerId: string): void {
    held.value = { containerId, mode: "cut" };
}

/** Holds a container to be duplicated by each paste until something else replaces it. */
export function copy(containerId: string): void {
    held.value = { containerId, mode: "copy" };
}

/** What is held, resolved through a link: pasting a link to a chat pastes the chat. */
function subjectId(): string | undefined {
    const id = held.value?.containerId;
    if (!id) {
        return undefined;
    }
    return containersById.get(id)?.linkTo ?? id;
}

/** Whether a paste into this container would be allowed, and why it would not. */
export function canPaste(parentId: string | undefined): boolean {
    const current = held.value;
    const id = subjectId();
    if (!current || !id || !parentId || parentId === id) {
        return false;
    }
    const parent = containersById.get(parentId);
    const source = containersById.get(id);
    if (!canContain(parent?.type, source?.type)) {
        return false;
    }
    return current.mode === "cut" || isCopyable(source?.type);
}

/**
 * Whether "Paste as link" into this container is allowed: the held thing (through a link) must be
 * referencable and the destination must take links. Either clipboard mode qualifies.
 */
export function canPasteLink(parentId: string | undefined): boolean {
    const id = subjectId();
    if (!held.value || !id || !parentId) {
        return false;
    }
    const parent = containersById.get(parentId);
    const source = containersById.get(id);
    return isReferencable(source?.type) && canContain(parent?.type, "link");
}

/**
 * Carries out the paste. A cut empties the clipboard and a copy does not — pasting the same thing
 * into three places is a copy's whole purpose, and a cut has already happened once it lands.
 */
export async function paste(parentId: string): Promise<void> {
    const current = held.value;
    const id = subjectId();
    if (!current || !id || !canPaste(parentId)) {
        return;
    }
    if (current.mode === "cut") {
        held.value = undefined;
        await moveContainer(current.containerId, parentId);
        return;
    }
    await copyContainer(id, parentId);
}

/** Puts a link to the held container into `parentId`. The clipboard keeps what it holds, even after a cut. */
export async function pasteLink(parentId: string): Promise<void> {
    const id = subjectId();
    if (!id || !canPasteLink(parentId)) {
        return;
    }
    await linkContainer(id, parentId);
}
