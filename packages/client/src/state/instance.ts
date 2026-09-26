import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import type { InstanceSettings } from "@note/protocol";
import { readonly, ref, type DeepReadonly, type Ref } from "vue";

/**
 * What this deployment permits, as the shell needs to know it (ADR 0062).
 *
 * Cached for the lifetime of the tab, like the container-type catalogue in `state/search.ts` and for
 * the same reason: it is instance-wide, it changes only when an administrator changes it, and every
 * surface that cares would otherwise fetch it on every open.
 *
 * **The defaults here are the refusing ones**, so a fetch that has not happened yet — or one that
 * failed — behaves as though the instance reaches nowhere. The server holds the real gate, so being
 * wrong in this direction costs a feature until the answer arrives and being wrong in the other would
 * mean the panel promising something the platform then refuses.
 */
const settings = ref<InstanceSettings>({ upstreamSearch: false, updatedAt: null });

export const instanceSettings: DeepReadonly<Ref<InstanceSettings>> = readonly(settings);

let pending: Promise<void> | undefined;

/** Loads them once. Safe to call from anywhere that is about to act on one. */
export function ensureInstanceSettings(): Promise<void> {
    pending ??= api
        .getInstanceSettings()
        .then((loaded) => {
            settings.value = loaded;
        })
        .catch((error) => {
            // Not fatal, and not retried on a timer: the defaults refuse, so the failure mode is a
            // feature that stays off rather than a shell that does not work.
            logger.warn("could not read the instance settings", error);
            pending = undefined;
        });
    return pending;
}

/** What an administrator has just changed them to, so the rest of the tab sees it without a reload. */
export function rememberInstanceSettings(next: InstanceSettings): void {
    settings.value = next;
    pending = Promise.resolve();
}

/*
 * There is no `forget`. These are facts about the deployment and not about the person signed in, so
 * they survive a sign-out on the same tab exactly as the container-type catalogue does — the next
 * account is on the same instance, subject to the same policy.
 */
