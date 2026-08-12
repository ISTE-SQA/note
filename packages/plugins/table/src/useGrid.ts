import { readGrid, type Grid } from "./model.js";
import type { DocumentHandle } from "@note/plugin-api";
import { shallowRef, type ShallowRef } from "vue";

/**
 * The document, as something Vue can render.
 *
 * Loro is not reactive to Vue and never will be — it is a WASM document with its own change
 * notification — so the binding is deliberately dumb: any change at all, local or remote, re-reads
 * the whole grid through `toJSON`. A table is a few kilobytes and the read is one call into WASM, so
 * the honest cheap thing beats a clever incremental one that can drift out of step with the document
 * it is supposed to be showing.
 *
 * The caller owns the lifetime rather than `onScopeDispose`, because the handle it needs only exists
 * after an await and the effect scope is long gone by then.
 */
export function bindGrid(handle: DocumentHandle): { grid: ShallowRef<Grid>; dispose: () => void } {
    const grid = shallowRef<Grid>(readGrid(handle.doc));
    const refresh = (): void => {
        grid.value = readGrid(handle.doc);
    };

    const unsubscribe = handle.doc.subscribe(refresh);
    // Remote updates arrive as document events too, but a handle is free to apply a snapshot without
    // raising one — the initial load is exactly that — so both are listened to.
    const unwatch = handle.onRemoteUpdate(refresh);

    return {
        grid,
        dispose() {
            unsubscribe();
            unwatch();
        }
    };
}
