/**
 * How values travel along a run's wires: which inputs a node receives, if it is on this path at all,
 * and whether a failure has somewhere to go. A module of its own because it is the whole of the
 * runner's control flow and reads nothing but the plan and what has run so far.
 */

import { failedPort, type Plan, type PlannedNode } from "@note/container-model";
import type { WorkflowNodeState } from "@note/protocol";

/**
 * Whether anything is wired to a node's `failed` port (ADR 0149) — which is what turns its failure
 * from the end of the run into a path the run carries on down.
 */
export function failureIsWired(planned: Plan, nodeId: string): boolean {
    for (const other of planned.nodes.values()) {
        for (const wires of other.incoming.values()) {
            if (wires.some((wire) => wire.from === nodeId && wire.fromPort === failedPort.id)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * The values on a node's input ports, or `undefined` when the node is not on this path.
 *
 * The rule, once: a wired port needs one upstream that **ran and produced that port**. `control`
 * ports need only that the upstream ran. A port with no wire at all is answered from the node's
 * own `bindings`, which is how a folder picked in the properties panel reaches `parentId`.
 */
export function resolveInputs(
    node: PlannedNode,
    outputs: Record<string, Record<string, unknown>>,
    done: Map<string, { state: WorkflowNodeState; outputs: Record<string, unknown> }>
): Record<string, unknown> | undefined {
    const bindings =
        node.node.config.bindings !== null &&
        typeof node.node.config.bindings === "object" &&
        !Array.isArray(node.node.config.bindings)
            ? (node.node.config.bindings as Record<string, unknown>)
            : {};
    const values: Record<string, unknown> = {};

    for (const port of node.shape.inputs) {
        const wires = node.incoming.get(port.id);
        if (!wires || wires.length === 0) {
            if (bindings[port.id] !== undefined && bindings[port.id] !== "") {
                values[port.id] = bindings[port.id];
            }
            continue;
        }
        let found = false;
        for (const wire of wires) {
            const upstream = done.get(wire.from)?.state;
            // A step that failed fired exactly one port — the one that says so (ADR 0149).
            if (upstream !== "done" && !(upstream === "error" && wire.fromPort === failedPort.id)) {
                continue;
            }
            /*
             * A wire fires when its **port** produced something, not merely when its node ran.
             * That distinction is the whole of control flow: a branch is `done` either way, and
             * what says which arm was taken is that `then` has a value and `else` does not. The
             * one exception is `done` itself, which every node has and which carries nothing —
             * it means "finished", so a node that ran has fired it.
             */
            if (wire.fromPort === "done") {
                found = true;
                break;
            }
            const produced = outputs[wire.from];
            if (produced && wire.fromPort in produced && produced[wire.fromPort] !== undefined) {
                // Discarded for a control input, which asked whether it happened rather than what.
                if (port.type !== "control") {
                    values[port.id] = produced[wire.fromPort];
                }
                found = true;
                break;
            }
        }
        if (!found) {
            return undefined;
        }
    }
    return values;
}
