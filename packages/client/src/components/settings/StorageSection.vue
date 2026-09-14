<script setup lang="ts">
import OfflineSection from "@/components/settings/OfflineSection.vue";
import StorageBreakdown from "@/components/settings/StorageBreakdown.vue";
import { logger } from "@/lib/logger";
import { formatBytes, offlineState, offlineSupported } from "@/lib/offline";
import { localSegments, serverSegments, slotsFor, totalOf } from "@/lib/storage";
import { api } from "@/state/auth";
import { describeType, ensureContainerTypesLoaded } from "@/state/container-types";
import type { AccountStorage } from "@note/protocol";
import { Button } from "@note/ui/button";
import { Skeleton } from "@note/ui/skeleton";
import { RefreshCw } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";

/**
 * Settings → Storage (ADR 0163): what this account takes up, on the server and on this machine.
 *
 * It supersedes the Offline section, which is now its third part. Two measurements and one setting,
 * in the order somebody asks them: how big is my account, how much of it is on this computer, and
 * what should this computer keep.
 *
 * **The server half is shown everywhere**, a browser included, because it is a fact about the
 * account. The other two are the desktop app's: a browser tab keeps no copy worth measuring.
 *
 * **Owned, not readable.** A folder somebody shared with you is on their account. The sentence under
 * the server chart says so, because the local chart right below it *does* include what is shared —
 * a copy holds everything the account can read — and the two totals would otherwise look like a bug.
 */

const server = ref<AccountStorage | undefined>(undefined);
const loading = ref(true);
const problem = ref<string | undefined>(undefined);

async function load(): Promise<void> {
    loading.value = true;
    problem.value = undefined;
    try {
        server.value = await api.storage();
    } catch (error) {
        logger.warn("the account's storage could not be read", error);
        problem.value = "The server did not say how much this account stores. It needs to be reachable for this.";
    } finally {
        loading.value = false;
    }
}

onMounted(() => {
    void ensureContainerTypesLoaded();
    void load();
});

const desktop = offlineSupported();

/** A type's name as the registry gives it; the raw type for one no installed plugin declares any more. */
const label = (type: string): string => describeType(type)?.label ?? type;

const serverParts = computed(() => (server.value ? serverSegments(server.value, label) : []));
const localReport = computed(() => offlineState.value?.storage);
const localParts = computed(() => (localReport.value ? localSegments(localReport.value, label) : []));

/**
 * Colours by type, assigned from the server's ranking so both charts agree — and from this machine's
 * ranking only when the server has not answered, which is the one case there is nothing to agree with.
 */
const slots = computed(() =>
    slotsFor((server.value?.types ?? localReport.value?.types ?? []).map((usage) => usage.type))
);

const serverTotals = computed(() => {
    const storage = server.value;
    if (!storage) {
        return undefined;
    }
    const documents = storage.types.reduce((sum, usage) => sum + usage.documentBytes, 0);
    const attached = storage.types.reduce((sum, usage) => sum + usage.fileBytes, 0);
    const containers = storage.types.reduce((sum, usage) => sum + usage.containers, 0);
    return {
        total: documents + attached + totalOf(storage.trash),
        documents,
        attached,
        containers,
        trash: storage.trash
    };
});

/** Local time and minutes: this is "how fresh is what I am reading", not a timestamp to copy. */
const measured = (at: string): string =>
    new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
</script>

<template>
    <div class="flex flex-col gap-8" data-testid="storage-section">
        <div>
            <h2 class="text-lg font-semibold">Storage</h2>
            <p class="text-sm text-muted-foreground">
                What this account takes up — on the server, and on this machine.
            </p>
        </div>

        <!-- ——— On the server ——————————————————————————————————————————————————————————————— -->
        <section class="flex flex-col gap-4" data-testid="storage-server">
            <div class="flex items-baseline justify-between gap-3">
                <h3 class="text-base font-semibold">On the server</h3>
                <Button
                    variant="ghost"
                    size="sm"
                    :disabled="loading"
                    data-testid="storage-refresh"
                    aria-label="Measure again"
                    @click="load"
                >
                    <RefreshCw :class="loading && 'animate-spin'" />
                    <span v-if="server" class="text-xs text-muted-foreground">
                        measured {{ measured(server.measuredAt) }}
                    </span>
                </Button>
            </div>

            <p v-if="problem" class="text-sm text-destructive" data-testid="storage-server-problem">{{ problem }}</p>

            <template v-else-if="serverTotals">
                <!-- The headline, then the two halves it is made of. The files figure is the bucket's
                     own — each file once — because that is the number that answers "how much blob
                     storage"; the table counts a file once per container that holds it. -->
                <div class="flex flex-wrap items-end gap-x-10 gap-y-3">
                    <div class="flex flex-col">
                        <span class="text-3xl font-semibold" data-testid="storage-server-total">
                            {{ formatBytes(serverTotals.total) }}
                        </span>
                        <span class="text-xs text-muted-foreground">
                            {{ serverTotals.containers }}
                            {{ serverTotals.containers === 1 ? "container" : "containers" }}
                        </span>
                    </div>
                    <div class="flex flex-col">
                        <span class="text-lg font-medium tabular-nums">{{ formatBytes(serverTotals.documents) }}</span>
                        <span class="text-xs text-muted-foreground">Documents</span>
                    </div>
                    <div class="flex flex-col" data-testid="storage-server-files">
                        <span class="text-lg font-medium tabular-nums">{{ formatBytes(server!.files.bytes) }}</span>
                        <span class="text-xs text-muted-foreground">
                            Files · {{ server!.files.count }} {{ server!.files.count === 1 ? "file" : "files" }}
                        </span>
                    </div>
                    <div
                        v-if="serverTotals.trash.containers > 0"
                        class="flex flex-col"
                        data-testid="storage-server-trash"
                    >
                        <span class="text-lg font-medium tabular-nums">
                            {{ formatBytes(totalOf(serverTotals.trash)) }}
                        </span>
                        <span class="text-xs text-muted-foreground">
                            In the trash · {{ serverTotals.trash.containers }}
                        </span>
                    </div>
                </div>

                <StorageBreakdown
                    v-if="serverParts.length > 0"
                    :segments="serverParts"
                    :slots="slots"
                    testid="storage-server-chart"
                />
                <p v-else class="text-sm text-muted-foreground">This account stores nothing yet.</p>

                <p class="text-xs text-muted-foreground">
                    Counted against the account that owns it: something shared with you is stored on its owner's
                    account, not yours.
                    <template v-if="server!.files.bytes < serverTotals.attached">
                        The same file attached in two places is stored once, which is why the files above come to
                        {{ formatBytes(server!.files.bytes) }} while the table's attachments add up to
                        {{ formatBytes(serverTotals.attached) }}.
                    </template>
                    Documents keep their whole edit history, which is what lets a copy that was offline merge its
                    changes.
                </p>
            </template>

            <div v-else class="flex flex-col gap-3">
                <Skeleton class="h-8 w-40" />
                <Skeleton class="h-3 w-full" />
                <Skeleton class="h-24 w-full" />
            </div>
        </section>

        <!-- ——— On this machine —————————————————————————————————————————————————————————————— -->
        <section v-if="desktop" class="flex flex-col gap-4 border-t pt-6" data-testid="storage-local">
            <h3 class="text-base font-semibold">On this machine</h3>

            <template v-if="offlineState">
                <div v-if="offlineState.available" class="flex flex-col">
                    <span class="text-3xl font-semibold" data-testid="storage-local-total">
                        {{ formatBytes(offlineState.usage.bytes) }}
                    </span>
                    <span class="text-xs text-muted-foreground">
                        in the offline copy — everything this account can read that is kept here, shared things included
                    </span>
                </div>

                <StorageBreakdown
                    v-if="localReport && localParts.length > 0"
                    :segments="localParts"
                    :slots="slots"
                    testid="storage-local-chart"
                />
                <!-- An app older than the breakdown sends none: said, never drawn as zeroes. -->
                <p
                    v-else-if="!localReport && offlineState.available && offlineState.usage.bytes > 0"
                    class="text-xs text-muted-foreground"
                    data-testid="storage-local-unsaid"
                >
                    This version of the desktop app cannot break its copy down by type. Updating it adds the chart.
                </p>
            </template>
            <Skeleton v-else class="h-8 w-40" />

            <OfflineSection />
        </section>
    </div>
</template>
