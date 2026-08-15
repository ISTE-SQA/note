/*
 * The package entry (ADR 0026). Every component is also reachable on its own subpath —
 * `@note/ui/select` — which is what the shell and the plugins use; this barrel exists so the
 * whole library can be published as one namespace on `globalThis.__noteRuntime` (ADR 0004).
 *
 * Generated from the directories the shadcn-vue CLI has installed. Re-run the generator in
 * scripts/ after adding a component rather than editing this by hand.
 */
export { cn } from "@note/ui/lib/utils";
export * from "@note/ui/alert-dialog";
export * from "@note/ui/button";
export * from "@note/ui/card";
export * from "@note/ui/command";
export * from "@note/ui/context-menu";
export * from "@note/ui/dialog";
export * from "@note/ui/dropdown-menu";
export * from "@note/ui/input";
export * from "@note/ui/label";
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
