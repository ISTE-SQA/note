import type { CapabilityHandle, ContainerContext } from "@note/plugin-api";
import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { placeholderHeld } from "./placeholder-hold.js";
import { primeEmbed } from "./embed-size.js";
import { placeEmbed } from "./embed-placement.js";

/**
 * Files pasted or dropped into an editor becoming embedded file containers: the landing point held
 * through the edits made while the bytes travel, the stand-in drawn there meanwhile, and the upload
 * that replaces it with the real embed.
 *
 * A module of its own because it is the one path in this editor with state that lives for seconds
 * after the gesture — the held points, the previews and their object URLs — and nothing about how the
 * files were taken (a paste, a drop, the file chooser) changes any of it.
 */

/** Pastes and drops are numbered together: each is one set of files landing at one point. */
let nextUpload = 0;

/**
 * Holds the point the files will land at and starts the upload.
 *
 * The point is held in a state field rather than read again later because the upload takes seconds
 * and the person goes on typing meanwhile — see {@link pendingPastes}.
 */
export function takeFiles(ctx: ContainerContext, into: string, view: EditorView, pos: number, files: File[]): void {
    const id = ++nextUpload;
    const picture = files.find((file) => file.type.startsWith("image/") || file.type.startsWith("video/"));
    uploading.set(id, {
        label: files.length === 1 ? files[0]!.name || "file" : `${files.length} files`,
        preview: picture ? URL.createObjectURL(picture) : undefined,
        video: picture?.type.startsWith("video/") === true
    });
    view.dispatch({ effects: holdPaste.of({ id, pos }) });
    void uploadFiles(ctx, into, view, id, files);
}

/**
 * What each held paste is, for the stand-in drawn where it will land. Outside the state because it
 * never changes and holds an object URL that has to be revoked exactly once, when the paste is done.
 */
const uploading = new Map<number, { label: string; preview: string | undefined; video: boolean }>();

/**
 * **The paste, shown where it is going, at the size it is going to be.**
 *
 * Nothing used to appear until the file container had been made, the bytes hashed, a ticket asked
 * for, the bytes sent and checked, the row updated and the embed checked for a ring — four or five
 * round trips, seconds on a phone, with the screenshot simply not there and no sign that it would be.
 * The picture is on this machine already, so it is drawn from it at once, and the real embed takes its
 * place when the file is stored.
 *
 * **Drawn as the embed will be drawn** (ADR 0227): on a line of its own, where `placeEmbed` will put
 * the card, at the picture's own width capped at the column's, with the embed's padding round it. It
 * used to be a faded thumbnail capped at 24rem by 16rem inside the line, so a pasted picture appeared
 * at one size, became a card a line tall, then a box of no size at all, and only then the picture at
 * its real size — reported 2026-10-09 as two seconds of flicker between two sizes. Now the only thing
 * that changes when the embed lands is the caption going away, and it is laid over the picture rather
 * than under it, so it takes no room of its own. Anything that is not a picture gets its name.
 *
 * A video is drawn the same way, by a muted `<video>` that never plays — which shows its first frame,
 * and is the same picture of "this is where it goes" for a clip that takes ten times as long to send.
 */
class UploadingWidget extends WidgetType {
    constructor(readonly id: number) {
        super();
    }

    eq(other: UploadingWidget): boolean {
        return other.id === this.id;
    }

    toDOM(): HTMLElement {
        const what = uploading.get(this.id);
        const box = document.createElement("div");
        box.className = "cm-note-uploading";
        box.dataset.noteUpload = String(this.id);
        box.setAttribute("aria-live", "polite");
        if (what?.preview) {
            const picture = document.createElement(what.video ? "video" : "img");
            if (picture instanceof HTMLVideoElement) {
                picture.muted = true;
                picture.playsInline = true;
                picture.preload = "metadata";
            } else {
                picture.alt = "";
            }
            picture.src = what.preview;
            picture.className = "cm-note-uploading-picture";
            box.append(picture);
        }
        const caption = document.createElement("span");
        caption.className = "cm-note-uploading-label";
        caption.textContent = what?.preview ? "Uploading…" : `Uploading ${what?.label ?? "file"}…`;
        box.append(caption);
        return box;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

const holdPaste = StateEffect.define<{ id: number; pos: number }>();
const releasePaste = StateEffect.define<number>();

/** Where each paste still uploading will land, kept current through the edits made meanwhile. */
export const pendingPastes: StateField<ReadonlyMap<number, number>> = StateField.define<ReadonlyMap<number, number>>({
    create: () => new Map(),
    update(held, tr) {
        let next =
            tr.docChanged && held.size > 0
                ? new Map([...held].map(([id, pos]) => [id, tr.changes.mapPos(pos)]))
                : undefined;
        for (const effect of tr.effects) {
            if (effect.is(holdPaste)) {
                next ??= new Map(held);
                next.set(effect.value.id, effect.value.pos);
            } else if (effect.is(releasePaste)) {
                next ??= new Map(held);
                next.delete(effect.value);
            }
        }
        return next ?? held;
    },
    // A block widget, so it is computed from the state and not only the field: it stands **before
    // the line the embed will be written on** (`pasteLine`), or after the last line when that is past
    // the end — exactly where `placeEmbed` puts the card that replaces it.
    provide: (field) => [
        // The empty page's hint is not drawn under a paste that is about to fill it.
        placeholderHeld.from(field, (held) => held.size > 0),
        EditorView.decorations.compute([field], (state) => {
            const held = state.field(field);
            if (held.size === 0) {
                return Decoration.none;
            }
            return Decoration.set(
                [...held].map(([id, pos]) => {
                    const number = pasteLine(state, pos);
                    const widget = new UploadingWidget(id);
                    return number <= state.doc.lines
                        ? Decoration.widget({ widget, block: true, side: -1 }).range(state.doc.line(number).from)
                        : Decoration.widget({ widget, block: true, side: 1 }).range(state.doc.length);
                }),
                true
            );
        })
    ]
});

/**
 * The block line a picture pasted at `pos` goes on: this one when it is empty or the caret is at its
 * start, otherwise the one after — a screenshot pasted at the end of a sentence belongs under it, not
 * on top of it.
 */
function pasteLine(state: EditorState, pos: number): number {
    const line = state.doc.lineAt(pos);
    return line.text.trim() === "" || pos === line.from ? line.number : line.number + 1;
}

/** `image.png` is what every screenshot is called; a tree full of those is a tree nobody can read. */
function pastedName(file: File, index: number): string {
    if (!/^image\.\w+$/i.test(file.name) && file.name) {
        return file.name;
    }
    const extension = /\.(\w+)$/.exec(file.name)?.[1] ?? file.type.split("/")[1] ?? "png";
    const now = new Date();
    const pad = (value: number): string => String(value).padStart(2, "0");
    const stamp =
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
    return `Pasted image ${stamp}${index > 0 ? ` (${index + 1})` : ""}.${extension}`;
}

/**
 * **The stand-in's picture, laid over the card that replaces it until the card has drawn its own.**
 *
 * The card is held at the stand-in's size (`primeEmbed`) and the file's view is answered from this
 * tab (`recentUploads` in the shell), so nothing moves when the embed is written — but the card is
 * still empty for the frames its container takes to mount and its picture takes to decode, which on a
 * phone is long enough to see as a blink. A copy of the stand-in's picture is placed exactly where it
 * was, in the scroller so it moves with the page, and taken away once the card holds a picture that
 * has pixels — or after a second and a half, whatever the card is doing, so it can never outstay the
 * thing it is covering for.
 *
 * Answers a promise that settles when the copy is gone, so the object URL it shows can be revoked
 * then and not before.
 */
function veil(view: EditorView, picture: HTMLElement, containerId: string): Promise<void> {
    const scroller = view.scrollDOM;
    const at = picture.getBoundingClientRect();
    const frame = scroller.getBoundingClientRect();
    const copy = picture.cloneNode(true) as HTMLElement;
    copy.setAttribute("aria-hidden", "true");
    copy.style.cssText =
        `position:absolute;z-index:1;pointer-events:none;margin:0;` +
        `left:${at.left - frame.left + scroller.scrollLeft - scroller.clientLeft}px;` +
        `top:${at.top - frame.top + scroller.scrollTop - scroller.clientTop}px;` +
        `width:${at.width}px;height:${at.height}px`;
    scroller.append(copy);
    const started = performance.now();
    return new Promise((resolve) => {
        const check = (): void => {
            if (!copy.isConnected || drawnInCard(view, containerId) || performance.now() - started > 1500) {
                copy.remove();
                resolve();
                return;
            }
            requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
    });
}

/** Whether the card for `containerId` shows a picture with pixels in it, looked for through its shadow roots. */
function drawnInCard(view: EditorView, containerId: string): boolean {
    const card = view.contentDOM.querySelector(`[data-note-embed="${CSS.escape(containerId)}"]`);
    const find = (root: ParentNode): boolean => {
        for (const element of root.querySelectorAll("*")) {
            if (element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0) {
                return true;
            }
            if (element instanceof HTMLVideoElement && element.readyState >= 2) {
                return true;
            }
            if (element.shadowRoot && find(element.shadowRoot)) {
                return true;
            }
        }
        return false;
    };
    return card !== null && find(card.shadowRoot ?? card);
}

/**
 * Makes the file container for one pasted or dropped file under `into`, answering its id — or
 * `undefined`, logged and toasted, when the provider failed or answered no id.
 */
async function createPastedFile(
    ctx: ContainerContext,
    capability: CapabilityHandle,
    into: string,
    file: File,
    name: string
): Promise<string | undefined> {
    let created: string | undefined;
    try {
        const result = (await capability.invoke({
            containerId: into,
            parentId: into,
            name,
            type: file.type,
            bytes: file
        })) as { containerId?: string } | undefined;
        created = result?.containerId;
    } catch (error) {
        ctx.log.warn(`could not paste ${name}`, { error: String(error) });
        ctx.ui.toast(`Could not paste ${name}`, { kind: "error", description: String(error) });
    }
    return created;
}

/**
 * Holds the card for `created` at the size of the stand-in picture `shown`, when there is one and
 * the file is a picture or a video; does nothing otherwise.
 */
function primeFromStandIn(created: string, shown: HTMLElement | null, file: File): void {
    const standIn = shown?.parentElement;
    if (standIn && shown && /^(image|video)\//.test(file.type)) {
        primeEmbed(created, {
            block: standIn.getBoundingClientRect().height,
            card: shown.getBoundingClientRect().height,
            shape: { chrome: "none", size: "natural", keepsAspect: true }
        });
    }
}

async function uploadFiles(
    ctx: ContainerContext,
    into: string,
    view: EditorView,
    id: number,
    files: File[]
): Promise<void> {
    const veils: Promise<void>[] = [];
    try {
        const capability = await ctx.capabilities.get("file.create");
        if (!capability) {
            ctx.ui.toast("Files cannot be pasted here", {
                kind: "error",
                description: "No installed plugin provides a file container type."
            });
            return;
        }
        for (const [index, file] of files.entries()) {
            const created = await createPastedFile(ctx, capability, into, file, pastedName(file, index));
            // The editor may have closed while the bytes were on their way: the file is stored and in
            // the tree, and there is simply no longer a text for it to appear in.
            const pos = view.dom.isConnected ? view.state.field(pendingPastes, false)?.get(id) : undefined;
            if (!created || pos === undefined) {
                continue;
            }
            // The card that replaces the stand-in starts out the size the stand-in is: its height held
            // open while the file's own view mounts, and the shape a picture takes said before the
            // shell has looked it up — so the swap is the caption going away and nothing else.
            const shown = view.dom.querySelector<HTMLElement>(`[data-note-upload="${id}"] .cm-note-uploading-picture`);
            if (index === 0) {
                primeFromStandIn(created, shown, file);
            }
            // The stand-in goes **before** the embed is written, in the same task, so nothing is painted
            // between the two. Left in place, it sat on the line the embed was written onto and was then
            // moved under it: CodeMirror reused the card's element across those updates while
            // destroying the widget that had mounted the container into it, and the picture's card
            // was left mounted to nothing — an empty box until the page was reopened.
            const line = pasteLine(view.state, pos);
            // And the picture stays on screen over the place it was, until the card under it has
            // drawn its own — the file's view mounts, reads the row, decodes the bytes, a few frames
            // that were a blank and then a grey box at the right size. See `veil`.
            if (shown && index === 0) {
                veils.push(veil(view, shown, created));
            }
            view.dispatch({ effects: releasePaste.of(id) });
            // `fresh`: a file made a moment ago under this very container embeds nothing and cannot
            // close a ring, so the round trip that would ask is skipped.
            await placeEmbed(ctx, into, view, pos, created, "embed", line, { fresh: true });
            // The next file goes under this one, which is where the embed just left the caret.
            if (index < files.length - 1) {
                view.dispatch({ effects: holdPaste.of({ id, pos: view.state.selection.main.head }) });
            }
        }
    } finally {
        const preview = uploading.get(id)?.preview;
        uploading.delete(id);
        if (preview) {
            // Once nothing shows it any more: the veil over the new card is a copy of the stand-in.
            void Promise.all(veils).then(() => URL.revokeObjectURL(preview));
        }
        if (view.dom.isConnected) {
            view.dispatch({ effects: releasePaste.of(id) });
        }
    }
}
