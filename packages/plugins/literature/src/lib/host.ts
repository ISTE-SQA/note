/**
 * What a source can ask of the library it is being read in.
 *
 * A library mounts the source beside its list through `ui.embed` (`LibraryView`), which hands the
 * source a context of its own and nothing about where it is: the same view is drawn in a tab, in a
 * library's reading pane and in a split. The one thing that differs is whether there is a shelf around
 * it to filter, and the source has no way to name its host.
 *
 * So it asks the DOM. On mount the source dispatches {@link HOST_EVENT} — `composed`, so it crosses
 * the shadow roots between the two views — and a library around it fills the detail in. Nothing
 * answers in a tab, and the byline stays text. Synchronous, so the answer is there before the first
 * draw that needs it.
 */

import type { Ref } from "vue";

export const HOST_EVENT = "literature-host";

/** How wide the source's title is on one line, and how wide the row it sits in is — both in px. */
export interface TitleFit {
    title: number;
    row: number;
}

/**
 * The source's own controls, handed to a library so that it can draw them **with** its own.
 *
 * The source's Edit and the library's open and close are one row of icons in the reading pane, but
 * they belong to two views in two shadow roots, so neither can lay out the other's: they were placed
 * side by side by arithmetic and could not wrap together. Drawn in one group by the library they are
 * one flex container — a row beside a title that fits, a column beside one that would wrap.
 */
export interface SourceControls {
    canEdit: Readonly<Ref<boolean>>;
    editing: Readonly<Ref<boolean>>;
    /** Whether there is anything to go back to reading: a blank record stays in the form. */
    canFinish: Readonly<Ref<boolean>>;
    /** Measured by the source's reader; zeros while it is not drawn (the form is showing). */
    fit: Readonly<Ref<TitleFit>>;
    edit(): void;
    done(): void;
}

export interface LibraryHost {
    /** Narrows the shelf to this author's sources. */
    showAuthor(name: string): void;
    /** Draws the source's controls in the library's own group. Returns the way to take them back. */
    adopt(controls: SourceControls): () => void;
}

export interface HostRequest {
    host?: LibraryHost;
}

/** Asks whatever is around `element` whether it is a library. */
export function findHost(element: HTMLElement): LibraryHost | undefined {
    const request: HostRequest = {};
    element.dispatchEvent(new CustomEvent<HostRequest>(HOST_EVENT, { bubbles: true, composed: true, detail: request }));
    return request.host;
}

/** Answers the question for every source mounted under `element`. Returns the way to stop. */
export function provideHost(element: HTMLElement, host: LibraryHost): () => void {
    const answer = (event: Event): void => {
        (event as CustomEvent<HostRequest>).detail.host ??= host;
    };
    element.addEventListener(HOST_EVENT, answer);
    return () => element.removeEventListener(HOST_EVENT, answer);
}
