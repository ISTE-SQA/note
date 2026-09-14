import { documentOperations } from "./documents.js";
import { offeredActions, offeredCapabilities, pluginOperations } from "./plugins.js";
import { readOperations } from "./read.js";
import { OperationRegistry, type Operation, type OperationDeps } from "./registry.js";
import { skillOperations } from "./skills.js";
import { upstreamOperations } from "./upstream.js";
import { creatableTypes, writeOperations } from "./write.js";
import { workflowOperations } from "./workflows.js";

export {
    containerArgsOf,
    OperationRegistry,
    PullBudget,
    type Operation,
    type OperationContext,
    type OperationDeps,
    type OperationResult,
    type TextProjector,
    type WorkflowAuthor
} from "./registry.js";

/**
 * Everything the platform can be asked to do, assembled (ADR 0035, ADR 0037 item 1).
 *
 * Built **per turn**, not once at boot, and that is not laziness: the descriptions of three of these
 * operations enumerate the container types, capabilities and actions that exist right now, and
 * installing a plugin changes all three. A registry built at startup would be one deploy behind the
 * tree it is acting on, and the first symptom would be the agent insisting a container type does not
 * exist.
 *
 * The assembly is cheap — the type registry is cached and invalidated on a plugin change — and the
 * alternative, invalidating a built registry from the plugin hook, is the same cache with a second
 * copy of the invalidation logic.
 */
export async function buildRegistry(deps: OperationDeps): Promise<OperationRegistry> {
    const operations = [
        ...readOperations(deps),
        ...skillOperations(deps),
        ...writeOperations(deps),
        ...documentOperations(deps),
        ...workflowOperations(deps),
        ...upstreamOperations(deps),
        ...pluginOperations(deps)
    ];
    const [types, capabilities, actions] = await Promise.all([
        creatableTypes(deps),
        offeredCapabilities(deps),
        offeredActions(deps)
    ]);

    return new OperationRegistry(
        operations.map((operation) => describeWith(operation, { types, capabilities, actions }))
    );
}

/**
 * Appends what is installed to the operations whose usefulness depends on it.
 *
 * In the description rather than in the argument schema, for `create_container`, because `type` is
 * chosen by the model in the same call and a schema that varied by it would be a union of fourteen
 * objects — which several providers reject outright. `fields.ts`'s filter is what makes that safe;
 * this is what makes it usable. For the other two the list is genuinely prose: a capability's
 * description is a sentence its author wrote.
 */
function describeWith(
    operation: Operation,
    installed: { types: string[]; capabilities: string[]; actions: string[] }
): Operation {
    const list = (label: string, entries: string[]): string =>
        entries.length > 0 ? `\n\n${label}\n${entries.map((entry) => `- ${entry}`).join("\n")}` : "";

    switch (operation.name) {
        case "create_container":
            return { ...operation, description: operation.description + list("Types:", installed.types) };
        case "invoke_capability":
            return { ...operation, description: operation.description + list("Capabilities:", installed.capabilities) };
        case "run_action":
            return { ...operation, description: operation.description + list("Actions:", installed.actions) };
        default:
            return operation;
    }
}
