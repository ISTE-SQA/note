import type { Line } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { decodeEmbed, encodeEmbed, type EmbedRef } from "@note/editor-model";
import { acceptableExport, negotiateExport, type ExportOffer } from "@note/protocol";
import { setEmbedWidth } from "./embed-resize.js";
import { removeEmbed, selectEmbed } from "./embed-select.js";
import { showIcon } from "./icons.js";
import { openMenu, type MenuItem } from "./menu.js";
import { outboundConfig, type OutboundConfig } from "./outbound-facet.js";

/**
 * The ⋯ button on a block embed's card, and the menu it opens: reset the width, turn the card into a
 * reference, remove it, and — in a composer — choose the format it is sent as.
 *
 * A module of its own because it is the card's one control with a conversation behind it: each item
 * is an edit to the embed's source line, found again from the DOM when it runs.
 */

/**
 * Which line a mounted embed is on, asked of the DOM rather than remembered.
 *
 * A widget outlives none of the transactions around it — the decoration set is rebuilt on every
 * keystroke — so a position captured when the card was built is stale by the time anyone clicks it.
 * `posAtDOM` answers from the current view, and throws for an element on its way out of it.
 */
export function lineOf(view: EditorView, element: HTMLElement): Line | null {
    try {
        return view.state.doc.lineAt(view.posAtDOM(element));
    } catch {
        return null;
    }
}

/**
 * Rewrites this embed's line with a different `export=`, or with none.
 *
 * The same shape as `setEmbedWidth` and for the same reasons: the option lives in the source, so
 * choosing a format is an ordinary edit that moves with the text, undoes in one step, syncs to every
 * other window on the draft, and needs nothing else to be kept in step with it (ADR 0001).
 */
function setEmbedExportAs(view: EditorView, wrapper: HTMLElement, exportAs: string | undefined): void {
    if (view.state.readOnly) {
        return;
    }
    const line = lineOf(view, wrapper);
    const ref = line ? decodeEmbed(line.text) : null;
    if (!line || !ref) {
        return;
    }
    const insert = encodeEmbed({ ...ref, exportAs });
    if (insert !== line.text) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert }, userEvent: "input.export" });
    }
}

/**
 * "Send as …" — the formats this embed could leave as, in a composer.
 *
 * Only what the destination accepts is listed. A format mail would take and RocketChat would not is
 * not a choice a person is making in a chat composer; it is a file the recipient would be sent and
 * could not open, offered by a menu that knew better.
 *
 * The **negotiated** answer is what a ticked entry means when nobody has chosen: the menu shows the
 * default as selected rather than showing nothing selected, because "no choice" and "the first one"
 * look identical in the message that gets sent and should look identical here. Choosing that same
 * entry again clears the override rather than writing it — a draft whose source names the format that
 * was going to be used anyway is a draft that can never benefit from a better default.
 */
async function formatItems(
    view: EditorView,
    wrapper: HTMLElement,
    outbound: OutboundConfig,
    ref: EmbedRef
): Promise<MenuItem[]> {
    let offers: ExportOffer[];
    try {
        offers = (await outbound.formatsFor(ref.containerId)).filter((offer) =>
            acceptableExport(offer.mimeType, outbound.accepts, outbound.rejects)
        );
    } catch {
        // The type could not be asked — its plugin is not loaded, the container is gone. The rest of
        // the menu still works, which is the half that matters.
        return [];
    }
    // One offer is not a choice, and a menu that says "Send as: PDF" with nothing else under it is a
    // row of text pretending to be a control.
    if (offers.length < 2) {
        return [];
    }

    const negotiated = negotiateExport(offers, outbound.accepts, outbound.rejects) ?? offers[0];
    const effective = offers.find((offer) => offer.mimeType === ref.exportAs) ?? negotiated;
    return offers.map((offer) => ({
        section: "Send as",
        label: offer.label,
        icon: "file-output",
        checked: offer.mimeType === effective?.mimeType,
        disabled: view.state.readOnly,
        run: () => {
            setEmbedExportAs(view, wrapper, offer.mimeType === negotiated?.mimeType ? undefined : offer.mimeType);
            view.focus();
        }
    }));
}

/**
 * The ⋯ menu's own items for the card in `wrapper`: Reset width (when it has one), Turn into a
 * reference and Remove — each disabled on a read-only surface, and each reading the line again when run.
 */
function embedMenuItems(view: EditorView, wrapper: HTMLElement, ref: EmbedRef | null): MenuItem[] {
    // A width is set by dragging the edge, and a drag is not a gesture that can be undone by
    // dragging: getting back to "however wide this normally is" by hand is impossible, because
    // the default is not a number the person can see. So the menu says it in words.
    const items: MenuItem[] = [];
    if (ref?.width !== undefined) {
        items.push({
            label: "Reset width",
            icon: "move-horizontal",
            disabled: view.state.readOnly,
            run: () => {
                setEmbedWidth(view, wrapper, undefined);
                view.focus();
            }
        });
    }
    // A card is the thing itself on the page; a reference is its name inside a sentence. The
    // embed's width and send-as format mean nothing to a badge, so only the id and mode survive.
    items.push({
        label: "Turn into a reference",
        icon: "link",
        disabled: view.state.readOnly,
        run: () => {
            const at = lineOf(view, wrapper);
            const current = at ? decodeEmbed(at.text) : null;
            if (at && current) {
                const insert = encodeEmbed({ containerId: current.containerId, mode: "link" });
                view.dispatch({
                    changes: { from: at.from, to: at.to, insert },
                    selection: { anchor: at.from + insert.length },
                    userEvent: "input.embed-mode"
                });
                view.focus();
            }
        }
    });
    items.push({
        label: "Remove",
        icon: "trash",
        disabled: view.state.readOnly,
        run: () => {
            // Read again rather than closed over: the menu was open while the document could
            // have changed under it, from this editor or from a collaborator.
            const at = lineOf(view, wrapper);
            if (at) {
                view.dispatch(removeEmbed(view.state, at));
                view.focus();
            }
        }
    });
    return items;
}

/**
 * The ⋯ button in the card's top-right corner, and what is on its menu.
 *
 * Removing an embed had no gesture that did not involve knowing it was a line of markdown: put the
 * caret somewhere beside it and press Backspace, and hope that was the right line. A control on the
 * card itself is where a person looks for it, and it is the same corner every other card in the
 * product keeps its menu in.
 *
 * The menu is opened from `menu.ts`, which is also what draws the editor's right-click menu, so the
 * two are one object with one dismissal rather than two that drift apart.
 */
export function createEmbedMenu(view: EditorView, wrapper: HTMLElement): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-note-embed-menu";
    // Out of the tab order: the document's tab stop is the text, and a document with twenty embeds in
    // it should not be twenty presses deep. The menu is reachable from the keyboard through the
    // selection instead — Backspace on a selected embed is the same command.
    button.tabIndex = -1;
    showIcon(button, "ellipsis", "Embed options");
    // The card is selected as the menu opens, so the menu and the document agree about what it acts
    // on — and `preventDefault` keeps that selection from being undone by the browser's own focus.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
        event.preventDefault();
        const line = lineOf(view, wrapper);
        if (!line) {
            return;
        }
        selectEmbed(view, line);
        const ref = decodeEmbed(line.text);
        const items = embedMenuItems(view, wrapper, ref);

        // The format group, in a composer and nowhere else. It is the one thing on this menu that
        // needs an answer from the platform, so the menu is opened once, after it — a menu that
        // appeared and then grew a section under the pointer would move the item somebody was
        // reaching for.
        // Placed a frame later: selecting may have scrolled the card's top back into view (a tall
        // card whose ⋯ stays on screen while its top does not), and CodeMirror applies that scroll in
        // its next measure. Read before it, the menu opened where the button used to be.
        const place = (all: MenuItem[]): void => {
            requestAnimationFrame(() => {
                const box = button.getBoundingClientRect();
                openMenu(view.dom, box.left, box.bottom + 4, all);
            });
        };
        const outbound = view.state.facet(outboundConfig);
        if (!outbound || !ref) {
            place(items);
            return;
        }
        void formatItems(view, wrapper, outbound, ref).then((formats) => place([...items, ...formats]));
    });
    return button;
}
