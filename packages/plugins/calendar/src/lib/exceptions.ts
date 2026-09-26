import { exceptionsFrom, type ExportReader } from "./export.js";
import type { IcsEvent } from "./ics.js";
import { allChildren } from "./periods.js";
import { proseText, type ContainerContext } from "@note/plugin-api";

/**
 * What a page reads an event's parts through: its own container API and its own documents. The
 * service hands `export.ts` a reader built on its platform client instead (ADR 0006).
 */
export function readerOf(ctx: ContainerContext): ExportReader {
    return {
        children: (containerId) => allChildren(ctx.containers, containerId),
        notes: (containerId) => proseText(ctx, containerId)
    };
}

/** The changed occurrences of a series, read the page's way. See {@link exceptionsFrom}. */
export async function exceptionsOf(ctx: ContainerContext, seriesId: string): Promise<IcsEvent[]> {
    return await exceptionsFrom(readerOf(ctx), seriesId);
}
