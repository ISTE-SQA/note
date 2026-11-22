import { logger } from "./context.js";
import { api } from "./chat-api.js";
import type { AgentModel } from "@note/protocol";
import { computed, ref, type ComputedRef, type Ref } from "vue";

/**
 * The models the agent may use and the provider answering, read once for every chat in the window.
 *
 * Its own module because it belongs to no one chat: every session's model menu reads the same list.
 */

/** The models the agent may use, once {@link ensureAgentModelsLoaded} has read them. */
export const agentModels: Ref<AgentModel[]> = ref([]);
/** Which provider is answering. `mock` is worth saying out loud rather than pretending otherwise. */
export const agentProvider: Ref<"mock" | "litellm" | undefined> = ref(undefined);

let modelsLoad: Promise<void> | undefined;

/** Reads the agent's models and provider once; a failed read is forgotten, so the next call tries again. */
export function ensureAgentModelsLoaded(): Promise<void> {
    // No sign-in check: a plugin's bundle is only ever loaded behind the router's auth guard, so
    // there is a session by the time anything here can be called.
    modelsLoad ??= api
        .agentModels()
        .then((response) => {
            agentModels.value = response.models;
            agentProvider.value = response.provider;
        })
        .catch((error: unknown) => {
            modelsLoad = undefined;
            logger.warn("could not load the agent's models", error);
        });
    return modelsLoad;
}

/** The default model's id, for a chat that has not chosen one. */
export const defaultModel: ComputedRef<string | undefined> = computed(
    () => agentModels.value.find((model) => model.isDefault)?.id ?? agentModels.value[0]?.id
);
