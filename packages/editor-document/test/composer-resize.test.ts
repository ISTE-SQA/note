import { useComposerResize } from "../src/editor/composer-resize";
import type { ViewStateApi } from "@note/plugin-api";
import { describe, expect, it } from "vitest";
import { ref, type Ref } from "vue";

/**
 * What a dragged composer height *means* — the one decision in `composer-resize.ts`.
 *
 * The drag itself is a pointer gesture and belongs to a browser; what can be wrong here without
 * anything failing is the pair of custom properties the height turns into: a floor the text grows
 * above and shrinks back down to — neither a ceiling (a paste stopped at an invisible limit) nor a
 * fixed size (the box stopped growing at all), both reported on 2026-09-13.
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

    it("is a floor, and the text may still grow the box past it", () => {
        const resize = useComposerResize(undefined, () => null);
        resize.height.value = 300;
        expect(resize.style.value).toEqual({
            "--note-composer-min": "300px",
            "--note-composer-max": "max(300px, 50vh)"
        });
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
