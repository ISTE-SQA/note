<script setup lang="ts">
import { RelativeTime } from "@note/ui/time";
import { Button } from "@note/ui/button";
import { Skeleton } from "@note/ui/skeleton";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import type { SessionSummary } from "@note/protocol";
import { Monitor } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * The devices this account is signed in on (§6.4; the third of Milestone 5's stubs).
 *
 * A row is a refresh-token *family*, not a token: rotation replaces the token on every refresh, so a
 * list of tokens would be a list of the same laptop over and over. Revoking one ends that chain, and
 * the socket it is holding goes with it.
 *
 * This device is listed and cannot be revoked from here — signing yourself out is the button below,
 * and a list where one row quietly means something else is a list that gets clicked by accident.
 */

const sessions = ref<SessionSummary[]>([]);
const loading = ref(true);
const busy = ref<string | undefined>(undefined);

const others = computed(() => sessions.value.filter((session) => !session.current));

onMounted(load);

async function load(): Promise<void> {
    try {
        sessions.value = await api.listSessions();
    } catch (caught) {
        logger.warn("could not list sessions", caught);
    } finally {
        loading.value = false;
    }
}

/**
 * A user agent is a wall of tokens; what somebody wants from this row is "which of my machines is
 * this". So it is reduced to the browser and the platform, and the rest is left in the title
 * attribute for the one time in a hundred that the detail is the point.
 */
function describe(session: SessionSummary): string {
    const agent = session.userAgent ?? "";
    if (agent === "") {
        return "Unknown device";
    }
    const browser = /Edg\//.test(agent)
        ? "Edge"
        : /OPR\//.test(agent)
          ? "Opera"
          : /Firefox\//.test(agent)
            ? "Firefox"
            : /Chrome\//.test(agent)
              ? "Chrome"
              : /Safari\//.test(agent)
                ? "Safari"
                : // The fallback is the agent's own leading product token — `curl/8.5.0` is a session
                  // somebody really has, and "Browser" is a worse answer than the name it gave.
                  (/^([A-Za-z][\w.-]*)\//.exec(agent)?.[1] ?? "Unknown device");
    const platform = /Windows/.test(agent)
        ? "Windows"
        : /Android/.test(agent)
          ? "Android"
          : /iPhone|iPad/.test(agent)
            ? "iOS"
            : /Mac OS X/.test(agent)
              ? "macOS"
              : /Linux/.test(agent)
                ? "Linux"
                : "";
    return platform ? `${browser} on ${platform}` : browser;
}

async function revoke(session: SessionSummary): Promise<void> {
    busy.value = session.familyId;
    try {
        await api.revokeSession(session.familyId);
        sessions.value = sessions.value.filter((row) => row.familyId !== session.familyId);
        toast.success("That device has been signed out");
    } catch (caught) {
        logger.warn("could not revoke a session", caught);
        toast.error("Could not sign that device out", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = undefined;
    }
}

async function revokeOthers(): Promise<void> {
    busy.value = "others";
    try {
        const revoked = await api.revokeOtherSessions();
        sessions.value = sessions.value.filter((row) => row.current);
        toast.success(revoked === 1 ? "One other device signed out" : `${revoked} other devices signed out`);
    } catch (caught) {
        logger.warn("could not revoke the other sessions", caught);
        toast.error("Could not sign the others out", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = undefined;
    }
}
</script>

<template>
    <section class="flex flex-col gap-3 rounded-lg border p-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
                <h3 class="text-sm font-medium">Signed in on</h3>
                <p class="text-sm text-muted-foreground">
                    Every device holding a live session. Signing one out ends it immediately, including anything it has
                    open.
                </p>
            </div>
            <Button
                v-if="others.length > 0"
                size="sm"
                variant="outline"
                :disabled="busy === 'others'"
                data-testid="revoke-other-sessions"
                @click="revokeOthers"
            >
                Sign out the others
            </Button>
        </div>

        <Skeleton v-if="loading" class="h-12 w-full" />

        <ul v-else class="flex flex-col gap-2" data-testid="session-list">
            <li
                v-for="session in sessions"
                :key="session.familyId"
                class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm"
            >
                <Monitor class="size-4 shrink-0 text-muted-foreground" />
                <span class="font-medium" :title="session.userAgent ?? undefined">{{ describe(session) }}</span>
                <span v-if="session.current" class="rounded bg-muted px-1.5 py-0.5 text-xs">this device</span>
                <span v-if="session.ip" class="select-text text-xs text-muted-foreground">{{ session.ip }}</span>

                <span class="ml-auto text-xs text-muted-foreground">
                    <template v-if="session.lastUsedAt"
                        >last used <RelativeTime :value="session.lastUsedAt"
                    /></template>
                    <template v-else>since <RelativeTime :value="session.startedAt" /></template>
                </span>

                <Button
                    v-if="!session.current"
                    size="sm"
                    variant="ghost"
                    :disabled="busy === session.familyId"
                    @click="revoke(session)"
                >
                    Sign out
                </Button>
            </li>
        </ul>
    </section>
</template>
