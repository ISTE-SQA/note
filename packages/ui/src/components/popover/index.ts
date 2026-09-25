/**
 * `@note/ui/popover`: the CLI's popover, with a `PopoverContent` that stays inside the pane it was
 * opened in (`lib/boundary.ts`). The rest is re-exported unchanged; `components/ui/**` is CLI output
 * and is not edited, so the behaviour is a wrapper here and the export map points at it.
 */
export { Popover, PopoverAnchor, PopoverTrigger } from "@note/ui/components/ui/popover";
export { default as PopoverContent } from "./PopoverContent.vue";
