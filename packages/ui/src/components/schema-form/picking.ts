/**
 * How a form field that holds **another container's id** reaches the tree.
 *
 * `x-note-container` is a property whose value is a container — the folder a mirror files into, the
 * calendar an invitation lands in, the container a workflow trigger pretends to have received. What
 * a person needs there is a name and a way to choose one, and neither is anything this package can
 * answer: the picker is the shell's (it has the tree, the search index and the user's permissions)
 * and a plugin reaches it through `ctx.ui.pickContainer` instead.
 *
 * So the form is handed the two questions rather than importing an answer to them. That is what lets
 * one component draw a schema in the shell's settings dialog and inside a plugin's shadow root, which
 * is the whole reason it lives here (ADR 0004).
 */
export interface ContainerPicking {
    /** Opens the shell's picker. Resolves to the chosen id, or `null` if it was cancelled. */
    pick(options: { title?: string; types?: string[] }): Promise<string | null>;
    /**
     * The title to show for an id that is already stored.
     *
     * Asked for a container this session may never have listed — a setting outlives a sidebar's
     * cache — so it is a promise, and `undefined` means "no longer there", which the field says.
     */
    title(id: string): Promise<string | undefined>;
    /**
     * The configured container's children of one type, for an `x-note-children` field: each one's
     * `config[valueKey]` and its title. Absent where the form is not about an existing container —
     * a create dialog has nothing to list yet.
     */
    children?(containerType: string, valueKey: string): Promise<ChildOption[]>;
}

/** One row of an `x-note-children` checklist. */
export interface ChildOption {
    /** What is stored when the row is unticked. */
    value: string;
    label: string;
}
