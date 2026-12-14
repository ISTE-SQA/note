<script setup lang="ts">
import { defaultLabel, shapeOf, type NodeContext } from "@note/container-model";
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import type { ContainerPicking } from "@note/ui/schema-form";
import type { WorkflowEdge, WorkflowNode, WorkflowNodeTemplate, WorkflowPort } from "@note/protocol";
import { computed, ref, watch } from "vue";
import PayloadField from "./PayloadField.vue";

/**
 * “Pretend this happened.”
 *
 * ### Why the Run button needed this
 *
 * A workflow that starts at *Mail received* cannot be tried by pressing Run. The run enters at that
 * trigger — it is the only door — and the trigger fires with an empty payload, so the message it was
 * supposed to read is not there, the `read` step has no container, and everything downstream is
 * skipped. The canvas showed a run that did nothing and said nothing was wrong, and the only way to
 * see the graph work was to send yourself a mail and wait.
 *
 * So Run asks first. **The trigger's own output ports are the form**: they are already the exact
 * description of what an event delivers — `container`, `from`, `subject`, `text` — derived from the
 * same manifest the real delivery is validated against, so a plugin that adds a trigger gets a
 * simulation dialog with no client change at all. There is nothing to keep in step, because there is
 * no second description of the payload anywhere.
 *
 * ### What it is not
 *
 * It does not fake the *event*, only the payload. Nothing is delivered to any subscription and the
 * filters on the trigger (“subject contains…”) are not applied — a simulated run is the graph being
 * walked with values you chose, which is what a person wants when the question is “does my graph do
 * the right thing with this mail”. The run history says `(simulated)` so a test today is not mistaken
 * for a delivery next month.
 *
 * A graph whose only trigger is *Run by hand* never sees this dialog: there is nothing to choose and
 * nothing to fill in, so Run runs.
 *
 * ### Why the wired ports come first
 *
 * `mail.received` delivers nine things and a graph typically reads two of them. Nine boxes is a wall,
 * and a wall is what somebody scrolls past rather than fills in — so the ports this graph has a wire
 * from are the form, and the rest are behind a fold. The graph itself says which those are, which is
 * the same trick the rest of this canvas plays: nothing is configured twice.
 */

const props = defineProps<{
    open: boolean;
    /** The graph's trigger nodes — the doors a run may enter by. */
    triggers: readonly WorkflowNode[];
    templates: readonly WorkflowNodeTemplate[];
    /** The graph's wires, so the ports it actually reads can be offered first. */
    edges: readonly WorkflowEdge[];
    starting?: boolean;
    /** A trigger that delivers a container needs the shell's picker to pretend one. */
    picking: ContainerPicking;
}>();

const emit = defineEmits<{
    "update:open": [open: boolean];
    run: [request: { nodeId: string; payload: Record<string, unknown> }];
}>();

const context = computed<NodeContext>(() => ({ templates: props.templates }));

const chosenId = ref<string>("");
const values = ref<Record<string, unknown>>({});

/** The door, defaulting to the only one there is. */
const chosen = computed(() => props.triggers.find((node) => node.id === chosenId.value) ?? props.triggers[0]);

const nameOf = (node: WorkflowNode): string => node.label || defaultLabel(node, context.value);

/**
 * What the trigger delivers, as fields.
 *
 * `control` is dropped because it carries no value — a control output means only "this happened", and
 * this dialog *is* the "this happened". `time` is dropped for the opposite reason: the runner fills it
 * with the moment the run started, and a box offering to set it would be offering to lie about when.
 */
const fields = computed<WorkflowPort[]>(() =>
    chosen.value
        ? shapeOf(chosen.value, context.value).outputs.filter((port) => port.type !== "control" && port.id !== "time")
        : []
);

/** The ports this graph has a wire from — what it will actually read out of the trigger. */
const wired = computed(
    () => new Set(props.edges.filter((edge) => edge.from === chosen.value?.id).map((edge) => edge.fromPort))
);

const used = computed(() => fields.value.filter((port) => wired.value.has(port.id)));
const unused = computed(() => fields.value.filter((port) => !wired.value.has(port.id)));

/** Reset when it opens, and when the door changes: last week's subject is not a sensible default. */
watch(
    () => [props.open, chosenId.value] as const,
    () => {
        if (props.open) {
            values.value = {};
        }
    }
);
watch(
    () => props.open,
    (open) => {
        if (open) {
            chosenId.value = props.triggers[0]?.id ?? "";
        }
    },
    { immediate: true }
);

function set(portId: string, value: unknown): void {
    const next = { ...values.value };
    if (value === "" || value === undefined || value === null) {
        delete next[portId];
    } else {
        next[portId] = value;
    }
    values.value = next;
}

function go(): void {
    if (chosen.value) {
        emit("run", { nodeId: chosen.value.id, payload: values.value });
    }
}
</script>

<template>
    <Dialog :open="open" @update:open="emit('update:open', $event)">
        <DialogContent class="flex max-h-[80vh] flex-col gap-4 sm:max-w-lg" data-testid="workflow-simulate">
            <DialogHeader>
                <DialogTitle>Run it as if something had happened</DialogTitle>
                <DialogDescription>
                    Nothing is really delivered. The graph is walked with the values you put here, and the run is
                    recorded as simulated.
                </DialogDescription>
            </DialogHeader>

            <!--
                The form is the flex child that gives up its height; the `ScrollArea` inside it is
                what actually scrolls. A `<form>` cannot be the component — it has to stay a form for
                the submit — and the fields want the gap between them, so the gap moves in with them.

                The viewport gives up its height the same way, as a flex child of the `ScrollArea`.
                Its own `h-full` resolves against nothing here: the dialog is only *max*-height, so
                no box above it has a definite one, and the viewport grew to its fields and ran out
                over the footer and the bottom of the dialog.
            -->
            <form class="flex min-h-0 flex-col" @submit.prevent="go">
                <ScrollArea
                    class="flex min-h-0 flex-1 flex-col [&>[data-slot=scroll-area-viewport]]:min-h-0 [&>[data-slot=scroll-area-viewport]]:flex-1"
                >
                    <!-- `pr-3` keeps the fields clear of the scrollbar, `pl-[3px]` is their focus ring. -->
                    <div class="flex flex-col gap-4 pr-3 pl-[3px]">
                        <div v-if="triggers.length > 1" class="flex flex-col gap-1.5">
                            <Label for="workflow-simulate-trigger">Start at</Label>
                            <Select
                                :model-value="chosen?.id ?? ''"
                                @update:model-value="chosenId = String($event ?? '')"
                            >
                                <SelectTrigger id="workflow-simulate-trigger" class="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem v-for="node in triggers" :key="node.id" :value="node.id">
                                        {{ nameOf(node) }}
                                    </SelectItem>
                                </SelectContent>
                            </Select>
                        </div>

                        <p v-if="fields.length === 0" class="text-muted-foreground text-sm">
                            This trigger delivers nothing to fill in, so there is nothing to pretend.
                        </p>
                        <p v-else-if="used.length === 0" class="text-muted-foreground text-sm">
                            Nothing is wired out of this trigger yet, so nothing here will be read.
                        </p>

                        <PayloadField
                            v-for="port in used"
                            :key="port.id"
                            :port="port"
                            :value="values[port.id]"
                            :picking="picking"
                            @update="set(port.id, $event)"
                        />

                        <details v-if="unused.length > 0" class="flex flex-col gap-4">
                            <summary class="text-muted-foreground cursor-pointer text-xs select-none">
                                Everything else this trigger delivers ({{ unused.length }})
                            </summary>
                            <div class="mt-4 flex flex-col gap-4">
                                <PayloadField
                                    v-for="port in unused"
                                    :key="port.id"
                                    :port="port"
                                    :value="values[port.id]"
                                    :picking="picking"
                                    @update="set(port.id, $event)"
                                />
                            </div>
                        </details>
                    </div>
                </ScrollArea>
            </form>

            <DialogFooter>
                <Button type="button" variant="ghost" :disabled="starting" @click="emit('update:open', false)">
                    Cancel
                </Button>
                <Button type="button" :disabled="starting || !chosen" data-testid="workflow-simulate-run" @click="go">
                    Run
                </Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
