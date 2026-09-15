import { reactive } from "vue";

/**
 * When the coloured square behind a face steps aside.
 *
 * The initials' colour is the picture's backdrop so that a face never flashes in (`MessageRow`). But a
 * picture is not always a photograph that covers its square: an icon with transparent rounded corners
 * showed that colour through them, as a few blue-green pixels at each corner of the face. So the
 * colour holds only until the picture has actually drawn, and then the square is transparent and the
 * picture's own corners are the ones that show.
 *
 * One set for the whole plugin, keyed by URL, rather than a flag per component: the same face is drawn
 * in every row of a transcript and in lists, and once the browser has the picture every later copy of
 * it draws at once, so there is nothing to wait for twice.
 */
const drawn = reactive(new Set<string>());

/** For the picture's `load` event. */
export function pictureLoaded(url: string): void {
    if (url) {
        drawn.add(url);
    }
}

/** The square's background: the initials' colour, until a picture has drawn over it. */
export function faceBackground(url: string | undefined, colour: string): string {
    return url && drawn.has(url) ? "transparent" : colour;
}
