import type { WorkflowRun, WorkflowRunPage } from "@note/protocol";
import type { ContainerContext } from "@note/plugin-api";
import { onBeforeUnmount, ref, type Ref } from "vue";

/** How often an unfinished run is asked about again while one is shown. */
const pollMs = 5000;

/** What {@link useRunHistory} hands the canvas: the newest runs, and how to read them again. */
export interface RunHistory {
    /** The newest twenty runs of the workflow, newest first, as the server last said. */
    runs: Ref<WorkflowRun[]>;
    /** Reads the history again. Never throws; a failure is logged and the old list kept. */
    load: () => Promise<void>;
}

/**
 * A workflow's run history, kept current (ADR 0037).
 *
 * Three ways a new answer is asked for, each covering what the others cannot:
 *
 *  - **The runner's announcement.** A run's start and its end are announced as an `updated` change of
 *    the workflow container (`WorkflowRunner.announceRuns`), so a run a trigger, the assistant or
 *    another device started appears here without the view being reopened. A `content` nudge is the
 *    graph being edited and says nothing about runs, so it is not one of them.
 *  - **`shell.reconnected`**, because the announcement is not a write: a window whose socket was down
 *    when a run began has no row in its catch-up to be told by.
 *  - **A five-second poll while a shown run is unfinished.** Steps are not announced — one write per
 *    step is what the announcement exists to avoid — so a running run's progress is still asked for.
 *
 * A quoted graph (`quoted`) has no Runs tab, so it reads and listens to nothing. Answers that arrive
 * out of order are dropped: only the newest read, for the workflow still shown, is applied.
 */
export function useRunHistory(ctx: ContainerContext, containerId: Ref<string>, quoted: boolean): RunHistory {
    const runs = ref<WorkflowRun[]>([]);
    let asked = 0;

    async function load(): Promise<void> {
        if (quoted) {
            return;
        }
        const ticket = ++asked;
        const workflowId = containerId.value;
        try {
            const answer = await ctx.core.request<WorkflowRunPage>(
                `/api/workflows/${encodeURIComponent(workflowId)}/runs?limit=20`
            );
            if (ticket === asked && workflowId === containerId.value) {
                runs.value = answer.runs;
            }
        } catch (error) {
            ctx.log.warn("could not load the workflow's runs", { error: String(error) });
        }
    }

    if (!quoted) {
        const poll = window.setInterval(() => {
            if (runs.value.some((run) => run.state === "running" || run.state === "awaiting")) {
                void load();
            }
        }, pollMs);
        const stopChanged = ctx.containers.onChanged((event) => {
            if (event.containerId === containerId.value && event.change !== "content") {
                void load();
            }
        });
        const stopReconnected = ctx.events.on("shell.reconnected", () => void load());
        onBeforeUnmount(() => {
            window.clearInterval(poll);
            stopChanged();
            stopReconnected();
        });
    }

    return { runs, load };
}
