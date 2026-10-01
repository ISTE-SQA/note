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

export const HOST_EVENT = "literature-host";

export interface LibraryHost {
    /** Narrows the shelf to this author's sources. */
    showAuthor(name: string): void;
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
