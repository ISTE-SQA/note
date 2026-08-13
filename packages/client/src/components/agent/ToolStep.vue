<script setup lang="ts">
import StepRow from "@/components/agent/StepRow.vue";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { ChatStep } from "@note/protocol";
import {
    ChevronRight,
    CircleAlert,
    FilePlus2,
    FileSearch,
    Info,
    List,
    LoaderCircle,
    PencilLine,
    Search,
    Wrench
} from "@lucide/vue";
import { computed } from "vue";
import { ref } from "vue";

/**
 * One tool call, as a row on the rail.
 *
 * The collapsed line carries everything worth knowing at a glance — what ran, on what, what came back
 * and how long it took — because a stack of rows saying "search_containers" with a chevron is a stack
 * of rows nobody expands. The arguments are rendered as prose rather than dumped as JSON for the same
 * reason: `{"q":"invoice"}` is not more precise than `“invoice”`, it is only less readable.
 *
 * Expanding shows the tool's own output verbatim. That is the honest thing to show: it is what the
 * model read, and an answer that misreads it can only be diagnosed against it.
 */
const props = defineProps<{ step: Extract<ChatStep, { kind: "tool" }>; first: boolean; last: boolean }>();

const open = ref(false);

const icons: Record<string, typeof Search> = {
    search_containers: Search,
    list_children: List,
    read_container: FileSearch,
    container_info: Info,
    create_container: FilePlus2,
    edit_container: PencilLine
};

const icon = computed(() => icons[props.step.tool] ?? Wrench);

const labels: Record<string, string> = {
    search_containers: "Searched",
    list_children: "Listed",
    read_container: "Read",
    container_info: "Looked up",
    create_container: "Created",
    edit_container: "Edited"
};

const label = computed(() => labels[props.step.tool] ?? props.step.tool);

/** The arguments a person would say out loud. Ids are noise; what was searched for is not. */
const subject = computed(() => {
    const args = props.step.args;
    const query = args.q ?? args.content ?? args.title;
    if (typeof query === "string" && query.trim()) {
        return `“${query.length > 60 ? `${query.slice(0, 60)}…` : query}”`;
    }
    const id = args.containerId ?? args.parentId;
    return typeof id === "string" ? `${id.slice(0, 8)}…` : "";
});
</script>

<template>
    <StepRow :first="first" :last="last" :expanded="open">
        <template #icon>
            <LoaderCircle v-if="step.state === 'running'" class="animate-spin" />
            <CircleAlert v-else-if="step.state === 'error'" class="text-destructive" />
            <component :is="icon" v-else />
        </template>

        <!-- Label, then what it ran on, then the outcome and the chevron against the right edge. The
             control belongs at the end of the row: leading it, it indents every label away from the
             rail and competes with the icon for the eye. -->
        <button
            type="button"
            class="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            :aria-expanded="open"
            :disabled="step.state === 'running'"
            data-testid="agent-tool-step"
            :data-tool="step.tool"
            :data-state="step.state"
            @click="open = !open"
        >
            <span class="shrink-0 font-medium text-foreground/80">{{ label }}</span>
            <span v-if="subject" class="min-w-0 flex-1 truncate">{{ subject }}</span>
            <span v-else class="flex-1" />
            <span v-if="step.summary" class="shrink-0 pl-2">{{ step.summary }}</span>
            <span v-if="step.seconds" class="shrink-0 tabular-nums opacity-60">{{ step.seconds }}s</span>
            <ChevronRight
                class="size-3.5 shrink-0 transition-transform"
                :class="[open && 'rotate-90', step.state === 'running' && 'opacity-0']"
            />
        </button>

        <ScrollArea v-if="open" class="mb-1 max-h-64 rounded-md bg-muted/50">
            <pre class="p-2 text-[0.6875rem] leading-relaxed whitespace-pre-wrap text-muted-foreground">{{
                step.detail || "No output."
            }}</pre>
        </ScrollArea>
    </StepRow>
</template>
