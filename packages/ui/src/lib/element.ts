/**
 * The rendered element behind a template ref, whether the ref names an element or a component.
 *
 * `ref` on a component gives Vue the **instance**, not the node, and none of `@note/ui`'s wrappers
 * forward a ref — so `ref="box"` on an `Input` yields something with no `focus`, no `select` and no
 * `getBoundingClientRect`. Typing the ref as the element hides it completely: the line compiles,
 * reads exactly like the one it replaced when a bare `<input>` became an `Input`, and throws at
 * runtime. A template ref's declared type is not checked against what the template puts in it.
 *
 * Written once here because the unwrap is the same everywhere and had been copied per call site —
 * twice in the calendar alone, once per shell view that focuses a field. Swapping a plain control for
 * a shared one should not mean re-deriving this.
 */
export function elementOf<T extends HTMLElement = HTMLElement>(value: unknown): T | undefined {
    if (value instanceof HTMLElement) {
        return value as T;
    }
    const root = (value as { $el?: unknown } | null | undefined)?.$el;
    return root instanceof HTMLElement ? (root as T) : undefined;
}
