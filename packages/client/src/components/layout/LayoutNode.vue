<script setup lang="ts">
import EditorPane from "@/components/layout/EditorPane.vue";
import PaneResizer from "@/components/layout/PaneResizer.vue";
import { ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { childrenOf } from "@/lib/layout-tree";
import { setSizes } from "@/state/layout";
import type { Layout, LayoutNode as LayoutNodeDocument } from "@note/protocol";
import { computed } from "vue";

/**
 * One node of the pane tree, recursive in its children: a leaf is a pane, anything else is a split
 * laid out along its own axis (Note.md §6.3).
 *
 * The document stores sizes as *relative weights* — the number a splitter drag produced, whatever it
 * was — while the splitter wants percentages of the group. Converting here rather than storing
 * percentages means a pane can be removed from the middle of a row without every sibling's stored
 * size becoming a lie.
 */
const props = defineProps<{ layout: Layout; node: LayoutNodeDocument }>();

const children = computed(() => childrenOf(props.layout, props.node.id));

const percentages = computed(() => {
    const total = children.value.reduce((sum, child) => sum + child.size, 0);
    return children.value.map((child) => (total > 0 ? (child.size / total) * 100 : 100 / children.value.length));
});

/**
 * The splitter emits its layout on mount as well as on every frame of a drag. Writing the mount one
 * back would mark the group dirty — and cost a request — on every reload, so a layout that matches
 * what we already have is dropped. Everything else is stored; the store's debounce is what turns a
 * drag into one PATCH.
 */
function onLayoutChanged(sizes: number[]): void {
    const current = percentages.value;
    if (sizes.length !== current.length || sizes.every((size, index) => Math.abs(size - current[index]) < 0.5)) {
        return;
    }
    setSizes(props.node.id, sizes);
}
</script>

<template>
    <EditorPane v-if="node.direction === null" :pane="node" />

    <ResizablePanelGroup
        v-else
        :direction="node.direction === 'row' ? 'horizontal' : 'vertical'"
        :data-node-id="node.id"
        @layout="onLayoutChanged"
    >
        <template v-for="(child, index) in children" :key="child.id">
            <PaneResizer v-if="index > 0" />
            <ResizablePanel :id="child.id" :order="index" :default-size="percentages[index]" :min-size="10">
                <LayoutNode :layout="layout" :node="child" />
            </ResizablePanel>
        </template>
    </ResizablePanelGroup>
</template>
