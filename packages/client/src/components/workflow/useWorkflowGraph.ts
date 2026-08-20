import {
    configureNode,
    labelNode,
    moveNode,
    plan,
    putEdge,
    putNode,
    readGraph,
    removeEdge,
    removeNode,
    setEnabled,
    shapeOf,
    type NodeContext,
    type Plan
} from "@note/container-model";
import { portsConnect, type WorkflowGraph, type WorkflowNode, type WorkflowNodeTemplate } from "@note/protocol";
import { uuidv7 } from "uuidv7";
import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from "vue";
import { documents, type DocumentStatus } from "@/lib/document";

/**
 * The seam between the graph document and the canvas (Note.md §8.2, ADR 0037).
 *
 * A workflow's content is a CRDT like a document's, so there is **no save button and no save route**:
 * every change here is a mutation of the Loro document, which the shell's socket ships, and a second
 * window sees it a moment later. That is the reason a graph is a document rather than a blob of
 * configuration — two people on one canvas is an ordinary thing, and last-write-wins over the whole
 * graph would lose the other person's new node rather than their position for one.
 *
 * ### Reading is a snapshot, writing is a mutation
 *
 * The canvas renders from {@link graph}, a plain value re-read whenever the document changes. It never
 * mutates that value: a drag calls {@link move}, a wire calls {@link connect}, and the new snapshot
 * arrives through the same path a remote change does. One direction of flow, so a local edit and a
 * remote one are indistinguishable by the time they reach the screen — which is what stops the two
 * ever disagreeing about what is on the canvas.
 *
 * ### The document does not tell us when *we* changed it
 *
 * Loro's subscription fires for remote updates; a local mutation is something this module already
 * knows about. So {@link refresh} is called after every local write as well, and the read is cheap
 * enough (a `toJSON` of two small maps) that doing it twice for one change costs nothing worth
 * measuring.
 */

export interface WorkflowGraphBinding {
    graph: Ref<WorkflowGraph>;
    status: Ref<DocumentStatus>;
    /**
     * Whether the document has arrived. The canvas waits for it before mounting — see the note in
     * `WorkflowView.vue` about why vue-flow has to be given a graph rather than handed one later.
     */
    loaded: Ref<boolean>;
    /** The planner's verdict, recomputed on every change. The same code the runner runs. */
    plan: Ref<Plan>;
    /** Problems by node id, for the red line under a box. */
    problemsByNode: Ref<Map<string, string[]>>;
    addFromTemplate(template: WorkflowNodeTemplate, at: { x: number; y: number }): string;
    move(nodeId: string, x: number, y: number): void;
    /**
     * Moves many nodes as **one** change — what the automatic layout writes.
     *
     * One transaction rather than a loop of `move`, and not only for the update size: a canvas in a
     * second window would otherwise watch the boxes walk to their new places one at a time, over as
     * many renders as there are nodes.
     */
    arrange(positions: Map<string, { x: number; y: number }>): void;
    configure(nodeId: string, config: Record<string, unknown>): void;
    rename(nodeId: string, label: string | undefined): void;
    remove(nodeId: string): void;
    connect(edge: { from: string; fromPort: string; to: string; toPort: string }): boolean;
    disconnect(edgeId: string): void;
    setEnabled(enabled: boolean): void;
    /** Whether a wire from here to there may be drawn. Asked while the pointer is moving. */
    canConnect(from: { node: string; port: string }, to: { node: string; port: string }): boolean;
}

const emptyGraph = (): WorkflowGraph => ({ nodes: [], edges: [], enabled: false });

export function useWorkflowGraph(
    containerId: Ref<string>,
    templates: Ref<readonly WorkflowNodeTemplate[]>
): WorkflowGraphBinding {
    const graph = ref<WorkflowGraph>(emptyGraph());
    const status = ref<DocumentStatus>("opening");
    const loaded = ref(false);
    const lease = shallowRef<ReturnType<typeof documents.open>>();
    let stopUpdates: (() => void) | undefined;

    const context = computed<NodeContext>(() => ({ templates: templates.value }));
    const planned = computed(() => plan(graph.value, context.value));
    const problemsByNode = computed(() => {
        const byNode = new Map<string, string[]>();
        for (const problem of planned.value.problems) {
            byNode.set(problem.nodeId, [...(byNode.get(problem.nodeId) ?? []), problem.message]);
        }
        return byNode;
    });

    function refresh(): void {
        const handle = lease.value?.handle;
        graph.value = handle ? readGraph(handle.doc) : emptyGraph();
    }

    /** Applies a change to the document and re-reads. See the note about local writes above. */
    function write(change: (doc: NonNullable<typeof lease.value>["handle"]["doc"]) => void): void {
        const handle = lease.value?.handle;
        if (!handle) {
            return;
        }
        change(handle.doc);
        // Loro batches into a transaction that commits on the microtask; committing here is what
        // makes the change visible to the very next `readGraph` rather than one tick later.
        handle.doc.commit();
        refresh();
    }

    watch(
        containerId,
        (id) => {
            stopUpdates?.();
            lease.value?.release();
            lease.value = undefined;
            graph.value = emptyGraph();
            if (!id) {
                return;
            }
            loaded.value = false;
            const opened = documents.open(id);
            lease.value = opened;
            status.value = opened.status.value;
            watch(opened.status, (value) => (status.value = value));
            stopUpdates = opened.handle.onRemoteUpdate(() => refresh());
            void opened.handle.ready
                .then(() => {
                    refresh();
                    loaded.value = true;
                })
                .catch(() => {
                    // A document that cannot be opened still has to stop the canvas waiting for it;
                    // `status` is what says why.
                    loaded.value = true;
                });
            refresh();
        },
        { immediate: true }
    );

    onBeforeUnmount(() => {
        stopUpdates?.();
        lease.value?.release();
    });

    function canConnect(from: { node: string; port: string }, to: { node: string; port: string }): boolean {
        if (from.node === to.node) {
            return false;
        }
        const source = graph.value.nodes.find((node) => node.id === from.node);
        const target = graph.value.nodes.find((node) => node.id === to.node);
        if (!source || !target) {
            return false;
        }
        const output = shapeOf(source, context.value).outputs.find((port) => port.id === from.port);
        const input = shapeOf(target, context.value).inputs.find((port) => port.id === to.port);
        if (!output || !input) {
            return false;
        }
        // The same predicate the planner uses and the runner honours, called here so the canvas
        // refuses a wrong wire while the pointer is still moving rather than at three in the morning.
        return portsConnect(output.type, input.type) && !closesALoop(from.node, to.node);
    }

    /**
     * Whether wiring these two would make a cycle.
     *
     * Asked on the canvas rather than left to the planner, because a loop is the one problem that is
     * *fatal* — the graph cannot run at all — and letting somebody draw it and then telling them the
     * whole workflow is broken is a worse answer than not letting go of the wire.
     */
    function closesALoop(from: string, to: string): boolean {
        const outgoing = new Map<string, string[]>();
        for (const edge of graph.value.edges) {
            outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
        }
        const seen = new Set<string>();
        const stack = [to];
        while (stack.length > 0) {
            const current = stack.pop()!;
            if (current === from) {
                return true;
            }
            if (seen.has(current)) {
                continue;
            }
            seen.add(current);
            stack.push(...(outgoing.get(current) ?? []));
        }
        return false;
    }

    return {
        graph,
        status,
        loaded,
        plan: planned,
        problemsByNode,

        addFromTemplate(template, at) {
            const node: WorkflowNode = {
                id: uuidv7(),
                kind: template.kind,
                x: Math.round(at.x),
                y: Math.round(at.y),
                // A copy, not the template's own object: two nodes from one picker row must not share
                // a configuration, or editing the prompt on one would edit it on the other.
                //
                // Through JSON rather than `structuredClone`, and not as a matter of taste: the
                // template came out of a `ref`, so what is in hand is a **reactive proxy**, and
                // `structuredClone` refuses one outright ("could not be cloned"). A node's config is
                // JSON by definition — it goes into a CRDT and into a jsonb column — so the round
                // trip loses nothing and strips the proxy on the way.
                config: JSON.parse(JSON.stringify(template.config)) as Record<string, unknown>
            };
            write((doc) => putNode(doc, node));
            return node.id;
        },

        move(nodeId, x, y) {
            write((doc) => moveNode(doc, nodeId, Math.round(x), Math.round(y)));
        },

        arrange(positions) {
            write((doc) => {
                for (const [nodeId, at] of positions) {
                    moveNode(doc, nodeId, Math.round(at.x), Math.round(at.y));
                }
            });
        },

        configure(nodeId, config) {
            write((doc) => configureNode(doc, nodeId, config));
        },

        rename(nodeId, label) {
            write((doc) => labelNode(doc, nodeId, label));
        },

        remove(nodeId) {
            write((doc) => removeNode(doc, nodeId));
        },

        connect(edge) {
            if (!canConnect({ node: edge.from, port: edge.fromPort }, { node: edge.to, port: edge.toPort })) {
                return false;
            }
            write((doc) => putEdge(doc, { id: uuidv7(), ...edge }));
            return true;
        },

        disconnect(edgeId) {
            write((doc) => removeEdge(doc, edgeId));
        },

        setEnabled(enabled) {
            write((doc) => setEnabled(doc, enabled));
        },

        canConnect
    };
}
