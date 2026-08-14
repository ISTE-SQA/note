<script setup lang="ts">
import EditorPane from "@/components/layout/EditorPane.vue";
import PaneResizer from "@/components/layout/PaneResizer.vue";
import { childrenOf, minPaneSize } from "@/lib/layout-tree";
import { setSizes } from "@/state/layout";
import type { Layout, LayoutNode as LayoutNodeDocument } from "@note/protocol";
import { computed, useTemplateRef } from "vue";

/**
 * One node of the pane tree, recursive in its children: a leaf is a pane, anything else is a split
 * laid out along its own axis (Note.md §6.3).
 *
 * The document stores sizes as *relative weights* — the number a divider drag produced, whatever it
 * was — while the box model wants a share of the group. Converting here rather than storing shares
 * means a pane can be removed from the middle of a row without every sibling's stored size becoming a
 * lie.
 *
 * ## Why this is flexbox and not a splitter component
 *
 * It used to be reka's `SplitterGroup`, and the pane tree is the one thing that library cannot do. A
 * `SplitterPanel` hands the group its size and its order **once, when it mounts**, and the group keeps
 * that snapshot: the constraints are only re-read when a min or max changes, and the panels are only
 * re-sorted when one registers. A pane tree changes shape while the window is up, so both went stale
 * the moment anybody split anything, and the group then recomputed its layout from those stale numbers:
 *
 * - Splitting one pane of a row of two rescaled the pane that was not touched — the emitted sizes did
 *   not add up to 100, so every panel was normalised to make them fit (`Invalid layout total size` in
 *   the console), and the emitted result was written straight back to the document.
 * - Inserting a pane *before* an existing one left two panels claiming the same order, so the group's
 *   idea of which panel was which drifted from the document's — sizes landed on the wrong panes and a
 *   drag moved the wrong divider.
 *
 * There is nothing to configure our way out of that, and the fix cannot be a remount either: keying the
 * group so its panels re-register would tear down and rebuild every editor in it, which is exactly what
 * `EditorPane` keeps `liveTabs` around to avoid. What the shell actually needs from a splitter is
 * `flex-grow` and a divider, and it already owns the divider (`PanelResizer` does this for the sidebar
 * and the agent panel). So the document is the only source of sizes now: nothing measures the panes and
 * writes back what it found, and a pane whose size nobody changed cannot move.
 */
const props = defineProps<{ layout: Layout; node: LayoutNodeDocument }>();

const group = useTemplateRef<HTMLElement>("group");

const children = computed(() => childrenOf(props.layout, props.node.id));

const shares = computed(() => {
    const total = children.value.reduce((sum, child) => sum + child.size, 0);
    return children.value.map((child) => (total > 0 ? (child.size / total) * 100 : 100 / children.value.length));
});

/**
 * The shares as they were when the current gesture started.
 *
 * A divider drag is measured from where it began, not frame to frame, so that pulling past a pane's
 * minimum and back is symmetrical: the divider stays at the minimum while the pointer is beyond it and
 * picks up again at the same place, rather than sliding by the accumulated overshoot.
 */
let baseline: number[] = [];

function onResizeStart(): void {
    baseline = shares.value;
}

/** The group's length along its own axis: what a pixel offset is a share of. */
function groupLength(): number {
    const rect = group.value?.getBoundingClientRect();
    if (!rect) {
        return 0;
    }
    return props.node.direction === "row" ? rect.width : rect.height;
}

/**
 * Applies a drag of the divider *before* `index`: the two panes either side of it trade the offset and
 * nothing else in the group moves. Only ever a pair, deliberately — a divider that pushes a run of
 * panes along once its neighbour is at its minimum is a gesture nobody can predict the end of.
 */
function onResize(index: number, offset: number): void {
    const total = groupLength();
    if (total <= 0 || baseline.length !== children.value.length) {
        return;
    }
    const before = index - 1;
    const minimum = Math.min(40, (minPaneSize / total) * 100);
    const wanted = (offset / total) * 100;
    const delta = Math.max(minimum - baseline[before], Math.min(baseline[index] - minimum, wanted));
    const sizes = [...baseline];
    sizes[before] += delta;
    sizes[index] -= delta;
    setSizes(props.node.id, sizes);
}
</script>

<template>
    <EditorPane v-if="node.direction === null" :pane="node" />

    <div
        v-else
        ref="group"
        class="flex h-full w-full min-h-0 min-w-0"
        :class="node.direction === 'row' ? 'flex-row' : 'flex-col'"
        :data-node-id="node.id"
        :data-direction="node.direction"
    >
        <template v-for="(child, index) in children" :key="child.id">
            <PaneResizer
                v-if="index > 0"
                :orientation="node.direction === 'row' ? 'vertical' : 'horizontal'"
                :value="shares[index - 1]"
                :label="node.direction === 'row' ? 'Resize panes left and right' : 'Resize panes up and down'"
                @start="onResizeStart"
                @resize="onResize(index, $event)"
            />
            <!-- `flex-basis: 0` so the share is the whole story: a pane's own content never gets a say
                 in how wide it is, which is what keeps a long document from pushing its neighbour out
                 of the window. -->
            <div
                class="flex min-h-0 min-w-0 flex-col"
                :style="{ flexGrow: shares[index], flexBasis: '0%' }"
                :data-slot-id="child.id"
            >
                <LayoutNode :layout="layout" :node="child" class="min-h-0 min-w-0 flex-1" />
            </div>
        </template>
    </div>
</template>
