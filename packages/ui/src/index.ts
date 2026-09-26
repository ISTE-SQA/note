/*
 * The package entry (ADR 0004). Every component is also reachable on its own subpath —
 * `@note/ui/select` — which is what the shell and the plugins use; this barrel exists so the
 * whole library can be published as one namespace on `globalThis.__noteRuntime` (ADR 0004).
 *
 * Generated from the directories the shadcn-vue CLI has installed.
 */
export { cn } from "@note/ui/lib/utils";
// Ours rather than the CLI's, and the two places that draw a form, a listing or a timestamp — the
// shell and a plugin inside a shadow root — are why they are here at all (ADR 0004).
export * from "@note/ui/container-list";
export * from "@note/ui/number-input";
export * from "@note/ui/sheet";
export * from "@note/ui/schema-form";
export * from "@note/ui/time";
export * from "@note/ui/alert-dialog";
export * from "@note/ui/badge";
export * from "@note/ui/button";
export * from "@note/ui/card";
export * from "@note/ui/checkbox";
export * from "@note/ui/command";
export * from "@note/ui/context-menu";
export * from "@note/ui/dialog";
export * from "@note/ui/dropdown-menu";
export * from "@note/ui/hover-card";
export * from "@note/ui/input";
export * from "@note/ui/label";
export * from "@note/ui/number-field";
export * from "@note/ui/popover";
export * from "@note/ui/resizable";
export * from "@note/ui/scroll-area";
export * from "@note/ui/select";
export * from "@note/ui/separator";
export * from "@note/ui/skeleton";
export * from "@note/ui/sonner";
export * from "@note/ui/switch";
export * from "@note/ui/textarea";
export * from "@note/ui/tooltip";
