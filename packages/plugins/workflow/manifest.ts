import type { PluginManifestInput } from "@note/protocol";

/**
 * The workflow canvas (Note.md §8.2, ADR 0037, ADR 0052).
 *
 * There is no `containerTypes` here and there will not be. `workflow` is a **platform** type: the
 * server creates the runs, a job executes the graph, the trigger subscriptions are rows in its
 * database, and `GET /containers/:id/text` reads `workflow@1` without a browser. None of that is a
 * reason for the *picture* of it to be built into the shell, and it was, for a year, on the argument
 * that a workflow's runner needs the user's whole ACL. It does — and a frontend is not the runner.
 *
 * So this declares two things and nothing else: that it draws that type, and which of the platform's
 * own routes the canvas needs. `/api/workflows` is the catalogue of steps, the run history and the
 * button that starts one. Every one of them is `requirePermission`-checked on the container, exactly
 * as it was when the same code lived in the shell.
 *
 * No backend either: a plugin service exists to reach something the browser may not (D4), and this
 * plugin reaches nothing at all.
 */
export const manifest = {
    id: "dev.note.workflow",
    version: "1.0.0",
    name: "Workflow",
    description: "The canvas for a workflow: its steps, its wires, and what its runs did.",
    icon: "workflow",
    renders: ["workflow"],
    platform: { api: ["/api/workflows"] },
    containerTypes: [],
    triggers: []
} satisfies PluginManifestInput;
