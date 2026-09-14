<script setup lang="ts">
import StepRow from "./StepRow.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import type { ChatStep } from "@note/protocol";
import {
    ChevronRight,
    CircleAlert,
    FilePlus2,
    FileSearch,
    CopyPlus,
    FileCode,
    FolderInput,
    Info,
    Link2,
    List,
    LoaderCircle,
    PencilLine,
    Play,
    Search,
    Sparkles,
    Tag,
    Trash2,
    Undo2,
    UserRoundCheck,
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
    read_document: FileCode,
    edit_document: PencilLine,
    container_info: Info,
    create_container: FilePlus2,
    edit_container: PencilLine,
    rename_container: Tag,
    move_container: FolderInput,
    copy_container: CopyPlus,
    link_container: Link2,
    restore_container: Undo2,
    delete_container: Trash2,
    invoke_capability: Sparkles,
    run_action: Play
};

const icon = computed(() => icons[props.step.tool] ?? Wrench);

/**
 * What the row says, in two tenses.
 *
 * The past tense is a claim, and a step is only entitled to make it once it has actually happened. A
 * call that is waiting for permission, or that was declined, or that failed, did **not** create
 * anything — and the row said "Created “Second folder”" for all three, beside a red icon and the word
 * "declined", which is a transcript contradicting itself about whether a folder exists.
 *
 * So: past tense for `done`, present for everything else, and the two lists are kept side by side
 * rather than derived from one another because English does not derive.
 */
const labels: Record<string, string> = {
    search_containers: "Searched",
    list_children: "Listed",
    read_container: "Read",
    read_document: "Read the source of",
    edit_document: "Edited",
    container_info: "Looked up",
    create_container: "Created",
    edit_container: "Edited",
    rename_container: "Renamed",
    move_container: "Moved",
    copy_container: "Copied",
    link_container: "Linked",
    restore_container: "Restored",
    delete_container: "Deleted",
    invoke_capability: "Called",
    run_action: "Ran"
};

const pending: Record<string, string> = {
    search_containers: "Search",
    list_children: "List",
    read_container: "Read",
    read_document: "Read the source of",
    edit_document: "Edit",
    container_info: "Look up",
    create_container: "Create",
    edit_container: "Edit",
    rename_container: "Rename",
    move_container: "Move",
    copy_container: "Copy",
    link_container: "Link",
    restore_container: "Restore",
    delete_container: "Delete",
    invoke_capability: "Call",
    run_action: "Run"
};

const label = computed(() => {
    if (props.step.state === "awaiting") {
        return "Waiting for you";
    }
    const table = props.step.state === "done" ? labels : pending;
    return table[props.step.tool] ?? props.step.tool;
});

/**
 * Why this call stopped, or would have (ADR 0035).
 *
 * Shown on the row rather than only in the dialog, because the dialog is gone a second after it is
 * answered and the transcript is what somebody reads afterwards. "Why did it ask about this and not
 * that" should have an answer on screen.
 */
const risks: Record<string, string> = {
    read: "",
    write: "",
    confirm: "always asks",
    never: "not permitted"
};

const riskNote = computed(() => (props.step.risk ? risks[props.step.risk] : ""));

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
            <UserRoundCheck v-else-if="step.state === 'awaiting'" class="text-amber-600 dark:text-amber-500" />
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
            :disabled="step.state === 'running' || step.state === 'awaiting'"
            data-testid="agent-tool-step"
            :data-tool="step.tool"
            :data-state="step.state"
            @click="open = !open"
        >
            <span class="shrink-0 font-medium text-foreground/80">{{ label }}</span>
            <span v-if="subject" class="min-w-0 flex-1 truncate">{{ subject }}</span>
            <span v-else class="flex-1" />
            <span v-if="riskNote" class="shrink-0 pl-2 opacity-60">{{ riskNote }}</span>
            <!--
                Not while it is waiting. An `awaiting` step's summary *is* the question, and since
                ADR 0091 the question is a card on the next row down — so the row and the card said
                the same sentence twice, stacked, one of them truncated.
            -->
            <span v-if="step.summary && step.state !== 'awaiting'" class="shrink-0 pl-2 truncate">
                {{ step.summary }}
            </span>
            <span v-if="step.seconds" class="shrink-0 tabular-nums opacity-60">{{ step.seconds }}s</span>
            <ChevronRight
                class="size-3.5 shrink-0 transition-transform"
                :class="[open && 'rotate-90', (step.state === 'running' || step.state === 'awaiting') && 'opacity-0']"
            />
        </button>

        <!--
            `scroll-area-bounded` and not `max-h-64`. reka's viewport is `height: 100%`, and a
            percentage height resolves against nothing when every box above it is `auto` clamped by a
            `max-height` — so the viewport took its *content's* height, the box was a scroll container
            exactly as tall as the thing it was meant to scroll, and a `list_workflow_steps` output
            ran down the transcript over everything under it with no bar to grab. `--scroll-area-bound`
            puts the maximum on the viewport itself, in a length that is definite. See the rule's own
            comment in `@note/ui/base.css`.
        -->
        <ScrollArea v-if="open" class="scroll-area-bounded mb-1 rounded-md bg-muted/50 [--scroll-area-bound:16rem]">
            <pre class="p-2 text-[0.6875rem] leading-relaxed whitespace-pre-wrap text-muted-foreground">{{
                step.detail || "No output."
            }}</pre>
        </ScrollArea>
    </StepRow>
</template>
