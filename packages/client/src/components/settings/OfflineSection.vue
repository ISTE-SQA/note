<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import {
    formatBytes,
    loadOfflineState,
    loadOutbox,
    offlineBusy,
    offlineState,
    outboxCount,
    outboxItems,
    setOfflinePolicy,
    watchOutbox,
    type OfflinePolicy
} from "@/lib/offline";
import { computed, onMounted, onUnmounted, ref } from "vue";

/**
 * How much of the instance this machine keeps (ADR 0041).
 *
 * The three answers the user asked for, in the order they thought of them: nothing, the recent part
 * up to a size, or everything. The middle one is the default, because installing a desktop
 * application is already saying you want it on the machine, and choosing to fill the disk should be
 * a decision somebody makes rather than one they inherit.
 *
 * This section exists only in the desktop app — `SettingsDialog` does not offer it in a browser,
 * where there is nothing to answer.
 */

const limitGb = ref(2);
const failure = ref<string | undefined>(undefined);

let stopWatching: (() => void) | undefined;
onUnmounted(() => stopWatching?.());

onMounted(async () => {
    stopWatching = watchOutbox();
    await loadOfflineState();
    const policy = offlineState.value?.policy;
    if (policy?.mode === "recent") {
        limitGb.value = Math.max(0.1, Math.round((policy.limitBytes / 1e9) * 10) / 10);
    }
});

const mode = computed(() => offlineState.value?.policy.mode ?? "recent");
const usage = computed(() => offlineState.value?.usage ?? { bytes: 0, rows: 0 });

async function choose(policy: OfflinePolicy): Promise<void> {
    failure.value = await setOfflinePolicy(policy);
}

async function chooseRecent(): Promise<void> {
    const gigabytes = Number.isFinite(limitGb.value) && limitGb.value > 0 ? limitGb.value : 2;
    limitGb.value = gigabytes;
    await choose({ mode: "recent", limitBytes: Math.round(gigabytes * 1e9) });
}

/** Local time, because "when did I write this" is a question about where the person was. */
function when(at: number): string {
    return new Date(at).toLocaleString();
}

const options = [
    {
        mode: "nothing" as const,
        title: "Nothing",
        detail: "Behaves like the web app: everything comes from the server, and none of it stays here."
    },
    {
        mode: "recent" as const,
        title: "What you have opened",
        detail: "Kept newest first, up to a limit. The oldest is dropped when the limit is reached."
    },
    {
        mode: "all" as const,
        title: "Everything",
        detail: "Every container this account can read, with no limit — so the server being down does not stop you."
    }
];
</script>

<template>
    <div class="flex flex-col gap-6">
        <div>
            <h2 class="text-lg font-semibold">Offline copy</h2>
            <p class="text-sm text-muted-foreground">
                What this machine keeps, so that it still works when the server does not.
            </p>
        </div>

        <p v-if="offlineState && !offlineState.available" class="text-sm text-destructive">
            This system offers no keyring to hold the copy's encryption key, so nothing is kept here. The app still
            works; it just needs the server.
        </p>

        <div class="flex flex-col gap-2">
            <button
                v-for="option in options"
                :key="option.mode"
                type="button"
                class="flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors hover:bg-accent/50"
                :class="mode === option.mode && 'border-brand bg-accent/40'"
                :disabled="offlineBusy || offlineState?.available === false"
                :data-testid="`offline-${option.mode}`"
                :data-selected="mode === option.mode || undefined"
                @click="option.mode === 'recent' ? chooseRecent() : choose({ mode: option.mode })"
            >
                <span class="text-sm font-medium">{{ option.title }}</span>
                <span class="text-xs text-muted-foreground">{{ option.detail }}</span>
            </button>
        </div>

        <div v-if="mode === 'recent'" class="flex items-end gap-3">
            <div class="flex flex-col gap-1.5">
                <Label for="offline-limit">Limit</Label>
                <div class="flex items-center gap-2">
                    <Input
                        id="offline-limit"
                        v-model.number="limitGb"
                        type="number"
                        min="0.1"
                        step="0.5"
                        class="w-28"
                        data-testid="offline-limit"
                    />
                    <span class="text-sm text-muted-foreground">GB</span>
                </div>
            </div>
            <Button variant="secondary" :disabled="offlineBusy" data-testid="offline-apply" @click="chooseRecent">
                Apply
            </Button>
        </div>

        <p class="text-sm text-muted-foreground" data-testid="offline-usage">
            Using {{ formatBytes(usage.bytes) }} for {{ usage.rows }} {{ usage.rows === 1 ? "item" : "items" }} on this
            machine.
        </p>

        <p v-if="failure" class="text-sm text-destructive">{{ failure }}</p>

        <!--
            The outbox (ADR 0043). Shown here rather than hidden behind a badge because the promise
            made when somebody pressed Send with no network was that it would go — and a promise with
            nowhere to check on it is how a message is lost for a week.
        -->
        <div v-if="outboxItems.length > 0" class="flex flex-col gap-2" data-testid="outbox">
            <div class="flex items-baseline justify-between">
                <h3 class="text-sm font-semibold">Waiting to send</h3>
                <Button variant="ghost" size="sm" data-testid="outbox-send" @click="loadOutbox({ action: 'send' })">
                    Try now
                </Button>
            </div>
            <div
                v-for="item in outboxItems"
                :key="item.id"
                class="flex items-center justify-between gap-3 rounded-lg border p-2.5"
                :data-state="item.state"
                data-testid="outbox-item"
            >
                <div class="min-w-0">
                    <p class="truncate text-sm">
                        {{ item.action === "send" ? "Message" : item.action }} · written {{ when(item.queuedAt) }}
                    </p>
                    <p v-if="item.failure" class="truncate text-xs text-destructive">{{ item.failure }}</p>
                    <p v-else class="text-xs text-muted-foreground">
                        {{ item.attempts === 0 ? "Waiting for a connection" : `Waiting — tried ${item.attempts}×` }}
                    </p>
                </div>
                <div class="flex shrink-0 gap-1">
                    <Button
                        v-if="item.state === 'failed'"
                        variant="secondary"
                        size="sm"
                        @click="loadOutbox({ action: 'retry', id: item.id })"
                    >
                        Try again
                    </Button>
                    <Button variant="ghost" size="sm" @click="loadOutbox({ action: 'discard', id: item.id })">
                        Discard
                    </Button>
                </div>
            </div>
            <p class="text-xs text-muted-foreground">
                What goes out later carries the time it went, not the time it was written — which is the mail protocol's
                rule, not ours. The time above is when you pressed Send.
            </p>
        </div>
        <p v-else-if="outboxCount.waiting === 0" class="text-xs text-muted-foreground" data-testid="outbox-empty">
            Nothing is waiting to be sent.
        </p>

        <!--
            Said here rather than left to be discovered: a copy is not a trash can. The setting is for
            working through a server outage and for seeding a new installation, and a deletion on the
            server is a deletion here too.
        -->
        <p class="text-xs text-muted-foreground">
            A copy follows the server, deletions included. It is what lets you keep working while the server is
            unreachable — not a way to get back something that was deleted.
        </p>
    </div>
</template>
