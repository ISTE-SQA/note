<script setup lang="ts">
import { SplitterResizeHandle } from "reka-ui";

/**
 * The divider between two panes.
 *
 * reka's handle for the behaviour, `.note-resizer` for the look — which is the whole reason this
 * exists rather than `components/ui/resizable`'s `ResizableHandle`. That one arrives from the shadcn
 * CLI dressed in its own appearance (a hairline, a 4px hit strip, an optional grip), and the shell
 * already has an answer to "what does a divider you can pull look like": the sidebar's edge and the
 * agent panel's have used it since they were written. Two answers on one screen is what this removes.
 *
 * CLAUDE.md §3 is the rule being followed here: `ui/` is CLI-owned output and is never hand-edited, so
 * a primitive that needs project behaviour gets wrapped outside it.
 */
</script>

<template>
    <SplitterResizeHandle class="note-resizer" data-testid="pane-resizer" />
</template>
