import { useComposerResize } from "../src/editor/composer-resize";
import type { ViewStateApi } from "@note/plugin-api";
import { describe, expect, it } from "vitest";
import { ref, type Ref } from "vue";

/**
 * What a dragged composer height *means* — the one decision in `composer-resize.ts`, and the whole of
 * a report from 2026-09-04: "these should automatically grow up to their max size when needed".
 *
 * The drag itself is a pointer gesture and belongs to a browser; what can be wrong here without
 * anything failing is the pair of custom properties the height turns into. A floor and a ceiling at
 * the same number pins the box open at whatever it was last dragged to; a ceiling alone lets it grow
 * with what is typed, exactly as it does under the 12rem default.
 */
function viewState(): { view: ViewStateApi; kept: Map<string, Ref<unknown>> } {
    const kept = new Map<string, Ref<unknown>>();
    return {
        kept,
        view: {
            ref<T>(name: string, initial: T): Ref<T> {
                const existing = kept.get(name) as Ref<T> | undefined;
                if (existing) {
                    return existing;
                }
                const made = ref(initial) as Ref<T>;
                kept.set(name, made);
                return made;
            }
        }
    };
}

describe("the height a composer was dragged to", () => {
    it("writes nothing at all until somebody has dragged", () => {
        const resize = useComposerResize(undefined, () => null);
        expect(resize.style.value).toEqual({});
    });

    it("is a ceiling, so the box still grows with what is written", () => {
        const resize = useComposerResize(undefined, () => null);
        resize.height.value = 300;
        expect(resize.style.value).toEqual({ "--note-composer-max": "300px" });
    });

    it("is the box's own height while the grip is held, or the gesture moves nothing", () => {
        const resize = useComposerResize(undefined, () => null);
        resize.height.value = 300;
        resize.dragging.value = true;
        expect(resize.style.value).toEqual({ "--note-composer-min": "300px", "--note-composer-max": "300px" });
    });

    it("goes back to the stylesheet's default when it is reset", () => {
        const resize = useComposerResize(undefined, () => null);
        resize.height.value = 300;
        resize.reset();
        expect(resize.style.value).toEqual({});
    });

    it("keeps the height in the view, under a key of its own", () => {
        const { view, kept } = viewState();
        const room = useComposerResize(view, () => null);
        const thread = useComposerResize(view, () => null, "composerHeight:thread");
        room.height.value = 200;
        thread.height.value = 400;
        expect(kept.get("composerHeight")?.value).toBe(200);
        expect(kept.get("composerHeight:thread")?.value).toBe(400);

        // The next instance of this view — a pane split, a tab dragged — is handed what the last one
        // left, which is the whole reason this is view state rather than a ref in a component.
        expect(useComposerResize(view, () => null).height.value).toBe(200);
    });

    it("keeps it in an ordinary ref for a composer with no view of its own", () => {
        const resize = useComposerResize(undefined, () => null);
        resize.height.value = 250;
        expect(useComposerResize(undefined, () => null).height.value).toBe(0);
    });
});
