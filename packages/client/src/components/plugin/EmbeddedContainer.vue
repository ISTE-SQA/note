<script setup lang="ts">
import ContainerHost from "@/components/plugin/ContainerHost.vue";
import { ensureContainer } from "@/state/containers";
import type { RenderMode } from "@note/protocol";
import { onMounted, ref } from "vue";

/**
 * What `UiApi.embed` mounts: one embedded container, inside its own shadow root inside the embedding
 * plugin's.
 *
 * The access decision is the whole reason this exists rather than a bare `ContainerHost`. §3.3 is
 * explicit that an embed the user may not read shows a placeholder and **never leaks the title**, so
 * the container row is fetched first and a refusal stops here — before anything with a title in it
 * has been rendered, and before the target plugin has been asked to do anything.
 */
const props = defineProps<{ containerId: string; mode: RenderMode }>();

const state = ref<"loading" | "ready" | "denied">("loading");

onMounted(async () => {
    try {
        await ensureContainer(props.containerId);
        state.value = "ready";
    } catch {
        // Deleted and forbidden are the same placeholder on purpose: telling them apart tells the
        // reader whether a container they cannot see exists.
        state.value = "denied";
    }
});
</script>

<template>
    <div class="note-embedded">
        <ContainerHost v-if="state === 'ready'" :container-id="containerId" :mode="mode" />
        <p v-else-if="state === 'denied'" class="note-embedded-message">You do not have access to this container.</p>
        <p v-else class="note-embedded-message">Loading…</p>
    </div>
</template>
