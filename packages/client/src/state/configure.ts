import type { ContainerTypeDescriptor } from "@/lib/api";
import { shallowRef, type ShallowRef } from "vue";

/**
 * The account dialog, as a promise — the same shape as `state/picker.ts` and for the same reason.
 *
 * A container type may declare `requiresConfiguration` (§2.3): a mail account cannot exist until
 * somebody has said which mailbox it is, and a chat server until somebody has said which server. Such
 * a type is created through this rather than through `createInto`, because "create it and rename it"
 * is the wrong shape for something that needs four answers before it means anything.
 *
 * The **shell** owns the dialog rather than the plugin, for the same reason it owns the picker: the
 * answers include credentials, and the platform is the only thing that knows where those may go
 * (ADR 0010). A plugin that collected its own password would have to be trusted with it.
 */

export interface ConfigureRequest {
    descriptor: ContainerTypeDescriptor;
    /** Where a new one goes. Absent when reconfiguring one that already exists. */
    parentId?: string;
    /** The container being reconfigured, with its stored configuration and the names of its secrets. */
    existing?: {
        id: string;
        title: string;
        config: Record<string, unknown>;
        /** Which credentials are already stored. Values are never sent to a browser. */
        secretNames: string[];
    };
}

export const pendingConfigure: ShallowRef<ConfigureRequest | undefined> = shallowRef(undefined);

let settle: ((containerId: string | null) => void) | undefined;

/** Resolves with the container's id once it is created or updated, or null if the dialog was closed. */
export function requestConfiguration(request: ConfigureRequest): Promise<string | null> {
    settle?.(null);
    return new Promise<string | null>((resolve) => {
        settle = resolve;
        pendingConfigure.value = request;
    });
}

/**
 * Settles the open configuration dialog with the container it created or updated, or `null` when it was
 * cancelled, and closes it.
 */
export function answerConfiguration(containerId: string | null): void {
    const resolve = settle;
    settle = undefined;
    pendingConfigure.value = undefined;
    resolve?.(containerId);
}
