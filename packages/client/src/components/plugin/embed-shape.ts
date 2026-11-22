/**
 * The shape an embed is drawn in — card or none, how wide, whether it keeps its proportions — decided
 * from the container's type and from where on the page this one instance sits, and written onto the
 * host's element for its stylesheet and resize handles to read.
 *
 * Asked once as the embed mounts and again if the container was not known yet (`embed.ts`).
 */
import { containerChain } from "@/lib/container-chain";
import { isDerived } from "@/state/container-types";
import { containersById, findContainer } from "@/state/containers";
import { ensurePluginsLoaded } from "@/state/plugins/loader";
import { containerTypeFor } from "@/state/plugins/registry";
import type { UiApi } from "@note/plugin-api";
import { watch, type Ref } from "vue";

/**
 * What a container type asks its host to draw around it when it is embedded, or `card` when it has no
 * opinion (`ContainerTypeImpl.embedChrome`).
 *
 * Answering this is the *host's* job, and for a long time nobody did it: the property was declared,
 * the table plugin set it to `none`, the editor had the rule that honours it, and no code ever put
 * the attribute on the element — so an embedded table was drawn inside a card it had explicitly asked
 * not to have, a second frame around content that has borders of its own.
 *
 * Both lookups can miss, and a miss is not an error. The type is unknown until the container row has
 * been fetched, and `embedChrome` is unknown until the plugin that declares the type has loaded; both
 * fall back to `card`, which is the documented default and the safer thing to draw.
 *
 * The type gets the last word about *this one instance* through `ContainerTypeImpl.embedShape`, which
 * is asked here because this is where both halves of the question are in hand: the row, and the page
 * it is being drawn on. It is how a screenshot pasted into a document is a picture and the same file
 * embedded elsewhere is a card.
 */
type DrawnShape = { chrome: "card" | "none"; size: "natural" | "measure" | "page"; keepsAspect: boolean };

const CARD: DrawnShape = { chrome: "card", size: "measure", keepsAspect: false };

/** A document five headings deep is a document; past that, whatever is up there is not this page. */
const INSIDE_THE_PAGE = 8;

/**
 * Whether the container drawn here is filed **anywhere inside the one it is being drawn inside** —
 * the `contained` half of `ContainerTypeImpl.embedShape`.
 *
 * The same second half `isAPage` (state/plugins.ts) asks, and asked for the same reason: the type says what a kind
 * of thing can be, and where the instance is filed says whether this one is it. A screenshot pasted
 * into a page is filed on that page; the same picture embedded on a second page is a file that lives
 * elsewhere, and a card is how the reader is told so.
 *
 * ## Inside, and not merely directly under
 *
 * This compared the parent with the host and nothing else, and that is wrong about the commonest
 * document there is: **a document's headings are containers** (ADR 0011), so a picture pasted under a
 * heading is filed under that heading's `document.section`, two or three levels down in a page whose
 * text is one string. Reported 2026-09-21 — a picture in "New Document" wearing the card again, and
 * it was two sections deep. Nothing about it is somewhere else; the tree simply has more joints in it
 * than the text does.
 *
 * So the walk climbs, and **only through containers the platform derives from their parent's own
 * content** (`derived`, the manifest flag): a document's sections and its code blocks are the whole
 * of that list today, and each of them exists because of something written in the page above it. Any
 * other ancestor is a place of its own — a directory, a mail folder, another document — and stops the
 * walk, which is what keeps a picture that lives in a mail a card when a page quotes that mail. An
 * unknown type stops it too, which is the safe direction: a card is what everything had before this.
 *
 * `false` for an element that names no container above it — a mail body, a fragment the render
 * service is drawing on its own.
 */
async function containedIn(
    container: { id: string; parentId: string | null },
    element: HTMLElement,
    within: string | undefined
): Promise<boolean> {
    // A host drawing another container's text inline says whose it is (`UiApi.embed`'s `within`): a
    // room draws its messages, and a picture pasted into one is filed under the message, not the room.
    const host = within ?? containerChain(element).find((id) => id !== container.id);
    if (host === undefined || container.parentId === null) {
        return false;
    }
    // **Both sides climb, and the answer is whether they meet on the same page.** Asking only whether
    // the picture's parent is at or under the host was right for a page and wrong for one of its
    // headings: open the *section* and the surface is the section, while the picture is filed on the
    // document above it — so a picture that had no card in the page grew one the moment the section it
    // is written in was opened on its own. Reported 2026-09-21. A section is the page's own content
    // (`derived`), so the page either of them belongs to is found the same way from either end.
    const page = await pageOf(container.parentId);
    return page !== undefined && (page === host || page === (await pageOf(host)));
}

/**
 * The container this one is *part of the content of* — itself, unless it is derived from a page above
 * it, in which case that page (ADR 0011: a document's headings and code blocks are containers).
 *
 * Stops at anything the platform does not derive: a directory, a mail folder, another document. That
 * is what keeps a picture that lives in a mail a card when a page quotes that mail, and a type nobody
 * can identify stops the walk too, which is the safe direction — a card is what everything had before
 * any of this.
 */
async function pageOf(containerId: string): Promise<string | undefined> {
    let id = containerId;
    for (let step = 0; step < INSIDE_THE_PAGE; step += 1) {
        const row = containersById.get(id) ?? (await findContainer(id));
        if (!row) {
            return undefined;
        }
        if (!isDerived(row.type) || row.parentId === null) {
            return id;
        }
        id = row.parentId;
    }
    return id;
}

/** How an embed of this container is drawn here — see {@link DrawnShape}; the card when that cannot be told. */
export async function embedShapeFor(
    containerId: string,
    element: HTMLElement | undefined,
    within?: string
): Promise<DrawnShape> {
    try {
        const container = containersById.get(containerId) ?? (await findContainer(containerId));
        if (!container) {
            return CARD;
        }
        await ensurePluginsLoaded();
        const impl = containerTypeFor(container.type)?.impl;
        // `partOfPage` reading out loud: a block of the page needs no card, because a card says "a
        // different container" about something that is part of this one (ADR 0084). Still separately
        // settable — a citation is drawn without a card because it is prose, and is not a block.
        const chrome = impl?.embedChrome ?? (impl?.partOfPage === true ? "none" : "card");
        const shape = { chrome, size: impl?.embedSize ?? "measure", keepsAspect: false };
        // The type's last word, about this one row in this one place (`ContainerTypeImpl.embedShape`).
        // A file is the type this exists for: what it holds was decided by whoever uploaded into it.
        const refined = impl?.embedShape?.({
            container,
            contained: element !== undefined && (await containedIn(container, element, within))
        });
        return refined ? { ...shape, ...refined } : shape;
    } catch {
        // Forbidden, deleted, or a registry that will not load. `EmbeddedContainer` renders the
        // placeholder for the first two, and a placeholder wants the card — at the width of a card,
        // since a sentence about not being allowed to look is prose in a box like any other.
        return CARD;
    }
}

/** What `ui.embed` is asked with, beyond the container and the element. */
export type EmbedOptions = Parameters<UiApi["embed"]>[2];

/**
 * Writes the decided shape onto the element the caller owns, where the host's stylesheet and its
 * resize handles read it.
 */
export function applyEmbedShape(element: HTMLElement, shape: DrawnShape, chrome: string, options: EmbedOptions): void {
    element.dataset.noteEmbedChrome = chrome;
    // How wide the type wants to be, said the same way and read by the same stylesheet
    // (`ContainerTypeImpl.embedSize`). A reference is a word in a sentence: it takes the line
    // it is in and is never capped, whatever the type it names would say about its own card.
    element.dataset.noteEmbedSize = options?.mode === "reference" ? "page" : shape.size;
    /*
     * And whether what is about to be drawn keeps its proportions (`EmbedShape.keepsAspect`).
     *
     * Read by the editor, which is the only host that offers a resize: a picture is dragged
     * from its bottom edge and its corner as well as its side, and everything else is a box
     * whose height is nobody's to choose. Said on the element rather than passed in for the
     * reason the two above are — the handles are drawn *outside* this shadow root, by the
     * host.
     */
    if (shape.keepsAspect && options?.mode !== "reference") {
        element.dataset.noteEmbedAspect = "";
    } else {
        delete element.dataset.noteEmbedAspect;
    }
}

/**
 * Re-asks the shape once, when a container that was not known at mount time arrives; returns the
 * watcher's stop. `showing` is read after the answer comes back, so a disposed embed is left alone.
 */
export function reshapeWhenKnown(
    containerId: string,
    element: HTMLElement,
    mounts: boolean,
    options: EmbedOptions,
    shape: Ref<DrawnShape>,
    applyShape: () => void,
    life: { showing: boolean }
): () => void {
    let known = containersById.get(containerId) !== undefined;
    return watch(
        () => containersById.get(containerId),
        async (row) => {
            if (known || !row) {
                return;
            }
            known = true;
            const next = await embedShapeFor(containerId, mounts ? element : undefined, options?.within);
            // The stop handle cannot cancel an answer already on its way, and the element this
            // would write on belongs to whoever called.
            if (!life.showing) {
                return;
            }
            shape.value = next;
            applyShape();
        }
    );
}
