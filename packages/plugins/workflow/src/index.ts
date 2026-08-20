import WorkflowView from "./WorkflowView.vue";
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
     * One component for every mode. A graph quoted in a page is the same canvas, read-only by virtue
     * of the permission it was mounted with — a second, smaller drawing of a workflow would be a
     * second thing to keep true.
     */
    render(): Component {
        return WorkflowView;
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
