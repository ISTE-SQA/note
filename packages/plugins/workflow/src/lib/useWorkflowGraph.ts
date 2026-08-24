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
    routeEdge,
    setEnabled,
    shapeOf,
    type NodeContext,
    type Plan
} from "@note/container-model";
import {
    portsConnect,
    type WorkflowContainerType,
    type WorkflowGraph,
    type WorkflowNode,
    type WorkflowNodeTemplate,
    type WorkflowWaypoint
} from "@note/protocol";
import { UndoManager } from "loro-crdt";
import { uuidv7 } from "uuidv7";
import type { ContainerContext, DocumentHandle } from "@note/plugin-api";
import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from "vue";

/**
 * How the document arrived, as far as this canvas needs to say so.
 *
 * The shell's document layer has a richer status; a plugin is handed a handle and a `ready` promise,
 * so the three states below are all that can be told apart from here — and they are the three the
 * canvas draws differently.
 */
export type DocumentStatus = "opening" | "ready" | "forbidden";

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
    /**
     * A container, dropped onto the canvas (ADR 0056).
     *
     * Not `addFromTemplate` with a config, because there is no template: the picker offers no
     * "Container" row, since a container node with no container in it is not a step anybody would
     * want. The gesture *is* the configuration — you get one of these by dragging a folder in, which
     * is why the only way to point it somewhere else is to drag a different one.
     *
     * The title and the type are captured at the drop so that the canvas can draw the box, and the
     * type so the planner can check a placement against it. Both are a *copy* of what the tree said
     * at that moment; the run re-reads the title, and a type does not change.
     */
    addContainer(container: { id: string; title: string; type: string }, at: { x: number; y: number }): string;
    /**
     * Turns a container that was picked in the properties panel into a box on the canvas, wired to
     * the port it was answering (ADR 0056).
     *
     * One transaction — the node, the wire, and the old binding removed together — so a graph is
     * never briefly answering one port two ways, and one Ctrl-Z puts it back as it was.
     */
    promote(
        target: { nodeId: string; portId: string },
        container: { id: string; title: string; type: string },
        at: { x: number; y: number }
    ): void;
    /**
     * Moves nodes — one, or all of them — as **one** change. A drag writes through here, and so does
     * the automatic layout.
     *
     * One transaction rather than a call per box, for three reasons that happen to agree: the update
     * is smaller, a canvas in a second window sees the graph move once rather than watching the boxes
     * walk to their places one at a time, and one gesture leaves one thing on the undo stack.
     *
     * `routes` is how the automatic layout writes the wires it computed **in the same transaction as
     * the boxes**. It has to be the same one: a graph whose nodes had moved but whose wires still bent
     * around where they used to be is a picture that is briefly wrong, and on a slow socket "briefly"
     * is long enough for a second window to render it.
     *
     * **A drag passes no routes, and that now means "straighten what I moved".** A stored route is a
     * statement about an arrangement of boxes — these bends, to get round that node, from that handle
     * — and moving one of its ends makes the statement false. Keeping it left the wire bent around
     * where the box used to be, which is the thing this parameter's own comment complains about,
     * arriving by the slower route. So every wire touching a moved node has its bends dropped in the
     * same transaction, and falls back to the route it derives from wherever its handles now are
     * (`defaultRoute`) — which is always tidy, because it is computed rather than remembered.
     *
     * Only the wires that touch a moved box. Routing a long wire round the middle of the graph by
     * hand and then nudging something at the other end of it must not undo the work.
     */
    arrange(positions: Map<string, { x: number; y: number }>, routes?: Map<string, readonly WorkflowWaypoint[]>): void;
    configure(nodeId: string, config: Record<string, unknown>): void;
    rename(nodeId: string, label: string | undefined): void;
    remove(nodeId: string): void;
    /**
     * Draws a wire.
     *
     * It used to also **clear the fixed input it superseded**, and the reason that is gone is worth
     * keeping: a port with a value set in the panel no longer has a dot on the box (see
     * `WorkflowNodeCard`'s `fixed`), so there is no gesture that can put a wire on one. The rule that
     * a port has exactly one answer is now a property of what the canvas *offers* rather than
     * something a handler undoes afterwards — which is the better place for it, because a rule that
     * fires after the fact has to be remembered by everything that writes an edge, and a dot that is
     * not there has to be remembered by nobody.
     */
    connect(edge: { from: string; fromPort: string; to: string; toPort: string }): boolean;
    disconnect(edgeId: string): void;
    /**
     * The bends a wire is made to pass through, replaced wholesale. An empty list makes it a plain
     * curve between its handles again.
     */
    route(edgeId: string, waypoints: readonly WorkflowWaypoint[]): void;
    setEnabled(enabled: boolean): void;
    /** Whether a wire from here to there may be drawn. Asked while the pointer is moving. */
    canConnect(from: { node: string; port: string }, to: { node: string; port: string }): boolean;
    /**
     * Takes back this peer's last change to the graph, and says whether there was one.
     *
     * Loro's undo manager rather than a stack of our own, for the reason the document editor uses it
     * (`editor-document/src/editor/crdt.ts`): it undoes *our* operations. A colleague moving a box on
     * the same canvas while we wire two others is an ordinary thing here, and a history that simply
     * reverted the document to an earlier version would take their box back with our wire.
     *
     * There is no button for it. A canvas is a direct-manipulation surface — Ctrl-Z is the gesture
     * people already have — and a toolbar that grew two more icons would be paying for the discovery
     * of a shortcut nobody needs to discover.
     */
    undo(): boolean;
    redo(): boolean;
}

const emptyGraph = (): WorkflowGraph => ({ nodes: [], edges: [], enabled: false });

export function useWorkflowGraph(
    ctx: ContainerContext,
    containerId: Ref<string>,
    templates: Ref<readonly WorkflowNodeTemplate[]>,
    /** The instance's container types, which is what the planner checks a placement against. */
    containerTypes: Ref<readonly WorkflowContainerType[]>
): WorkflowGraphBinding {
    const graph = ref<WorkflowGraph>(emptyGraph());
    const status = ref<DocumentStatus>("opening");
    const loaded = ref(false);
    const handle = shallowRef<DocumentHandle>();
    let stopUpdates: (() => void) | undefined;
    /**
     * The undo history for this document.
     *
     * Made when the document is opened, and dropped with it: an undo manager is bound to one document and
     * to one peer id, so carrying one across a change of container would offer to take back edits to
     * a graph that is no longer on screen.
     *
     * How much one Ctrl-Z takes back is decided per write rather than once here — see {@link write}.
     */
    let history: UndoManager | undefined;

    const context = computed<NodeContext>(() => ({
        templates: templates.value,
        containerTypes: containerTypes.value
    }));
    const planned = computed(() => plan(graph.value, context.value));
    const problemsByNode = computed(() => {
        const byNode = new Map<string, string[]>();
        for (const problem of planned.value.problems) {
            byNode.set(problem.nodeId, [...(byNode.get(problem.nodeId) ?? []), problem.message]);
        }
        return byNode;
    });

    function refresh(): void {
        graph.value = handle.value ? readGraph(handle.value.doc) : emptyGraph();
    }

    /**
     * Applies a change to the document and re-reads. See the note about local writes above.
     *
     * `merging` is what makes Ctrl-Z mean the right amount. Loro decides whether the commit about to
     * be made joins the previous undo step by comparing their times against the merge interval *as it
     * stands at that moment* — so the interval is set per write rather than once:
     *
     * - **a gesture** — a box dropped, a wire drawn, a step added or deleted — is always its own step,
     *   because each one is a separate thing a person did and taking back two of them because they
     *   happened within a second of each other is not what "undo" means on a canvas;
     * - **typing** — a prompt, a label — merges for a second, because the alternative is one undo step
     *   per letter.
     */
    function write(
        change: (doc: NonNullable<typeof handle.value>["doc"]) => void,
        merging: "gesture" | "typing" = "gesture"
    ): void {
        const open = handle.value;
        if (!open) {
            return;
        }
        history?.setMergeInterval(merging === "typing" ? 1000 : 0);
        change(open.doc);
        // Loro batches into a transaction that commits on the microtask; committing here is what
        // makes the change visible to the very next `readGraph` rather than one tick later.
        open.doc.commit();
        refresh();
    }

    watch(
        containerId,
        (id) => {
            stopUpdates?.();
            handle.value = undefined;
            history = undefined;
            graph.value = emptyGraph();
            status.value = "opening";
            if (!id) {
                return;
            }
            loaded.value = false;
            // The lease is the platform's to release: `ctx.document` ties it to this view's lifetime,
            // which is why nothing here has to remember to give it back (`onDispose`).
            void ctx
                .document(id)
                .then((opened) => {
                    if (containerId.value !== id) {
                        return;
                    }
                    handle.value = opened;
                    history = new UndoManager(opened.doc, {});
                    stopUpdates = opened.onRemoteUpdate(() => refresh());
                    refresh();
                    return opened.ready.then(() => {
                        if (containerId.value !== id) {
                            return;
                        }
                        status.value = "ready";
                        refresh();
                        loaded.value = true;
                    });
                })
                .catch(() => {
                    // A document that cannot be opened still has to stop the canvas waiting for it;
                    // `status` is what says why.
                    status.value = "forbidden";
                    loaded.value = true;
                });
        },
        { immediate: true }
    );

    onBeforeUnmount(() => {
        stopUpdates?.();
        history = undefined;
    });

    /**
     * Runs an undo or a redo and re-reads the graph.
     *
     * The re-read is the same one every local write does: Loro's subscription is for changes that
     * arrive from somewhere else, and this change came from here.
     */
    function step(direction: "undo" | "redo"): boolean {
        if (!history) {
            return false;
        }
        const moved = direction === "undo" ? history.undo() : history.redo();
        if (moved) {
            refresh();
        }
        return moved;
    }

    /**
     * The node's config without the fixed value for one port, or `undefined` when there was none.
     *
     * One caller left: {@link WorkflowGraphBinding.promote}, which turns a container picked in the
     * panel before ADR 0056 into a box wired to the port it was answering — the one remaining way a
     * wire and a fixed value meet, and it resolves them in a single transaction.
     */
    function withoutBinding(node: WorkflowNode | undefined, portId: string): Record<string, unknown> | undefined {
        if (!node) {
            return undefined;
        }
        const bound = node.config.bindings;
        if (bound === null || typeof bound !== "object" || Array.isArray(bound)) {
            return undefined;
        }
        const bindings = bound as Record<string, unknown>;
        if (!(portId in bindings)) {
            return undefined;
        }
        const next = { ...bindings };
        delete next[portId];
        return { ...node.config, bindings: next };
    }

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

        addContainer(container, at) {
            const node: WorkflowNode = {
                id: uuidv7(),
                kind: "container",
                x: Math.round(at.x),
                y: Math.round(at.y),
                config: { container: container.id, title: container.title, containerType: container.type }
            };
            write((doc) => putNode(doc, node));
            return node.id;
        },

        promote(target, container, at) {
            const node: WorkflowNode = {
                id: uuidv7(),
                kind: "container",
                x: Math.round(at.x),
                y: Math.round(at.y),
                config: { container: container.id, title: container.title, containerType: container.type }
            };
            const cleared = withoutBinding(
                graph.value.nodes.find((entry) => entry.id === target.nodeId),
                target.portId
            );
            write((doc) => {
                putNode(doc, node);
                putEdge(doc, {
                    id: uuidv7(),
                    from: node.id,
                    fromPort: "container",
                    to: target.nodeId,
                    toPort: target.portId
                });
                if (cleared) {
                    configureNode(doc, target.nodeId, cleared);
                }
            });
        },

        arrange(positions, routes) {
            // A move with no routes of its own straightens the wires it invalidated. See above.
            const straighten =
                routes ??
                new Map(
                    graph.value.edges
                        .filter(
                            (edge) =>
                                (positions.has(edge.from) || positions.has(edge.to)) &&
                                (edge.waypoints?.length ?? 0) > 0
                        )
                        .map((edge) => [edge.id, [] as WorkflowWaypoint[]])
                );
            write((doc) => {
                for (const [nodeId, at] of positions) {
                    moveNode(doc, nodeId, Math.round(at.x), Math.round(at.y));
                }
                for (const [edgeId, waypoints] of straighten) {
                    routeEdge(doc, edgeId, waypoints);
                }
            });
        },

        configure(nodeId, config) {
            write((doc) => configureNode(doc, nodeId, config), "typing");
        },

        rename(nodeId, label) {
            write((doc) => labelNode(doc, nodeId, label), "typing");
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

        route(edgeId, waypoints) {
            write((doc) => routeEdge(doc, edgeId, waypoints));
        },

        setEnabled(enabled) {
            write((doc) => setEnabled(doc, enabled));
        },

        canConnect,

        undo: () => step("undo"),
        redo: () => step("redo")
    };
}
