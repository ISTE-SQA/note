import WorkflowExport from "./views/WorkflowExport.vue";
import WorkflowView from "./views/WorkflowView.vue";
import { graphFor } from "./lib/graphs.js";
import { isNodeLocator, searchWorkflow } from "./lib/find.js";
import { readGraph } from "@note/container-model";
import { manifest } from "../manifest.js";
import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import type { Component } from "vue";

/**
 * The workflow canvas (Note.md §8.2, ADR 0037, ADR 0052).
 *
 * The type is the **platform's** — `manifest.ts` says why — and this is the picture of it. Everything
 * a person does here is a mutation of the graph's CRDT, so there is nothing to save and nothing to
 * fetch except what the canvas cannot derive: the catalogue of steps the server assembles from what
 * is installed, and the run history.
 */
const workflow: ContainerTypeImpl = {
    type: "workflow",

    /**
     * The middle of the canvas is the canvas's (ADR 0037).
     *
     * The flag is named for what a *document* does with a dropped container, and the question the
     * pane asks with it is the general one: does the view underneath want the body, or may a drop
     * anywhere in it open a tab? A workflow wants it — a container dropped here becomes a node — so
     * only the border strip splits the pane, exactly as on a page. Without this the pane took every
     * drop first and opened the folder in a tab, and the canvas never saw the event at all.
     */
    acceptsEmbeds: true,

    /**
     * One component for every mode. A graph quoted in a page is the same canvas, read-only by virtue
     * of the permission it was mounted with — a second, smaller drawing of a workflow would be a
     * second thing to keep true.
     */
    render(): Component {
        return WorkflowView;
    },

    /**
     * `Ctrl+F` inside a graph: which step (ADR 0059).
     *
     * A workflow's words are one line per step — a prompt, a task, a condition — and a canvas of
     * thirty steps is something you pan around. The platform's index can only say the workflow
     * matched, so `lib/find.ts` searches the same fields `graphToText` projects and `reveal` brings
     * the canvas to the step.
     */
    search(ctx, request) {
        return searchWorkflow(ctx, request, async () => {
            const handle = await ctx.document(ctx.containerId);
            await handle.ready;
            return readGraph(handle.doc);
        });
    },

    /** Selects that step and centres on it. `false` for a locator this type did not write. */
    reveal(ctx, hit) {
        return isNodeLocator(hit.locator) ? (graphFor(ctx)?.select(hit.locator.nodeId) ?? false) : false;
    },

    /**
     * A picture of the pipeline (§5.2).
     *
     * No `exportFormats` beside it, which is the point rather than an omission: a type that declares
     * nothing offers what the render service can make of this projection — a PDF and a PNG — and for a
     * graph those are the two honest answers. Its *words* are already `GET /containers/:id/text`,
     * which is what the agent and the index read, and the drawing is the only thing a file can carry
     * that they cannot.
     *
     * Not `render()`: the canvas is an editor with a toolbar, a side panel and a run history, and it
     * sizes itself to the pane it is in. `WorkflowExport.vue` is the same boxes and the same wires cut
     * to the graph's own rectangle.
     */
    async toExportable(): Promise<Component> {
        return WorkflowExport;
    }

    /**
     * No `toText`. `workflow@1` is a layout the **platform** owns and reads
     * (`server/src/containers/text.ts`), which is the same reason the type is not declared here: the
     * server answers `GET /containers/:id/text` for a workflow without a browser, and has since ADR
     * 0036. A projection in this bundle would be a second, worse copy of it.
     */
};

const plugin: NotePlugin = {
    id: manifest.id,
    containerTypes: [workflow]
};

export default plugin;
