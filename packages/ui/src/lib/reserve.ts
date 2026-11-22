import { onBeforeUnmount, watch, type Ref } from "vue";

/**
 * Reserves a template ref's element for as long as it is mounted, released when it goes or changes
 * and when the component unmounts. `target` is a `useTemplateRef`; `reserve` is the plugin
 * context's `ui.reserve`.
 *
 * For a corner button: the shell floats the agent's button in the bottom-right corner of a desktop
 * pane, and a plugin's own button there would sit on top of it unless the space is claimed. On the
 * phone there is nothing in that corner and the reservation costs nothing.
 */
export function useReserved(
    target: Readonly<Ref<HTMLElement | null | undefined>>,
    reserve: (element: HTMLElement) => () => void
): void {
    let release: (() => void) | undefined;
    watch(target, (current) => {
        release?.();
        release = current ? reserve(current) : undefined;
    });
    onBeforeUnmount(() => release?.());
}
