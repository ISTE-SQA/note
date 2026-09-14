import type { ContainerContext } from "@note/plugin-api";

/**
 * A reference already written into a page, drawn as the link it now is (ADR 0159).
 *
 * A document no longer makes `!embed[…]{mode=link}` — the badge did not work in a page, so the editor
 * stopped offering it and the agent stopped writing it — but pages written before that still hold
 * some. Rewriting every stored document to remove them is a migration over somebody's text for a
 * rendering decision, so they stay in the source and are drawn as what a person would write today: a
 * link to the container, labelled with its title, that opens it. The source is still one edit away
 * from an embed or a markdown link.
 *
 * Called for the `reference` render mode, which is what both the editor's widget and the read-only
 * renderer ask for when they meet one — including a link to `/c/<id>`, which the read-only renderer
 * draws the same way.
 */
export async function referenceAsLink(
    ctx: ContainerContext,
    containerId: string,
    element: HTMLElement
): Promise<() => void> {
    // No card and no border: this is a word in a sentence (`data-note-embed-chrome`, read by the host).
    element.dataset.noteEmbedChrome = "none";
    const anchor = element.ownerDocument.createElement("a");
    anchor.href = `/c/${containerId}`;
    anchor.className = "cm-note-link";
    anchor.dataset.testid = "document-reference-link";
    anchor.textContent = "…";
    anchor.addEventListener("click", (event) => {
        event.preventDefault();
        ctx.ui.open(containerId);
    });
    element.replaceChildren(anchor);

    let live = true;
    void ctx.containers
        .get(containerId)
        .then((container) => {
            if (live) {
                anchor.textContent = container.title || "Untitled";
            }
        })
        .catch(() => {
            if (live) {
                anchor.textContent = "a container you cannot open";
            }
        });
    return () => {
        live = false;
        anchor.remove();
    };
}
