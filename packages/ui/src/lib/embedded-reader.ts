import { nextTick } from "vue";

/** What {@link embeddedReader} hands back: the two calls a list with a reading pane makes. */
export interface EmbeddedReader {
    /** Shows `containerId` in the pane, or empties it for `undefined`; superseded by the next call. */
    mount(containerId: string | undefined): Promise<void>;
    /** Empties the pane for good and drops any mount still on its way. For `onBeforeUnmount`. */
    unmount(): void;
}

/**
 * The container being read beside a list, mounted with the shell's `ui.embed` into the pane element.
 *
 * Guarded by a generation counter because `ui.embed` is async and somebody clicking down a list is
 * faster than it resolves: without it two quick clicks can settle in the order they finished rather
 * than the order they were made, leaving the second-to-last one on screen. A mount that is superseded
 * while it is on its way never becomes visible, so it is disposed as soon as it arrives rather than
 * left to leak a mounted app behind the one that won.
 *
 * `embed` is the caller's, because how the pane draws its container (`mode`, `chrome`) is the list's
 * decision; it runs a tick after `mount`, once the pane element is there.
 */
export function embeddedReader(
    embed: (containerId: string, element: HTMLElement) => Promise<() => void>,
    element: () => HTMLElement | undefined
): EmbeddedReader {
    let dispose: (() => void) | undefined;
    let generation = 0;
    return {
        async mount(containerId) {
            const mine = ++generation;
            dispose?.();
            dispose = undefined;
            if (!containerId) {
                return;
            }
            await nextTick();
            const target = element();
            if (!target || mine !== generation) {
                return;
            }
            const mounted = await embed(containerId, target);
            if (mine === generation) {
                dispose = mounted;
            } else {
                mounted();
            }
        },
        unmount() {
            generation += 1;
            dispose?.();
            dispose = undefined;
        }
    };
}
