<script setup lang="ts">
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { desktopBridge, desktopUpdate, refreshDesktopUpdate, type UpdateState } from "@/lib/desktop-update";
import { shellNativeContract } from "@/lib/native-contract";
import { Button } from "@note/ui/button";
import { releasePlatformLabels, type DesktopRelease, type ReleasePlatform } from "@note/protocol";
import { Apple, Download, Loader2, Monitor, RefreshCw, Terminal } from "@lucide/vue";
import { computed, onMounted, onUnmounted, ref, type Component } from "vue";

/**
 * The desktop app: what this instance has, and where this copy of it stands (ADR 0101).
 *
 * Two halves that are deliberately in one section. **In a browser** it is a download page — the
 * installers this instance serves, one per platform, for somebody setting up a second machine.
 * **In the desktop app** it is also the updater, because "am I out of date" and "where do I get the
 * new one" are the same question and answering them in two places would mean two places to look.
 */

const releases = ref<DesktopRelease[]>([]);
const loading = ref(true);
const problem = ref<string | undefined>(undefined);
const busy = ref(false);

const icons: Record<ReleasePlatform, Component> = {
    "win-x64": Monitor,
    "linux-x64": Terminal,
    "mac-x64": Apple,
    "mac-arm64": Apple
};

const isDesktop = computed(() => desktopBridge()?.desktop === true);

/**
 * Whether the installer somebody would download is older than the shell they are looking at.
 *
 * The contract check exists so an old app refuses a new shell rather than breaking on it (ADR 0039),
 * which is a correct failure and an opaque one. Saying it here, next to the download, turns it into
 * an instruction.
 */
function tooOld(release: DesktopRelease): boolean {
    return release.nativeContract < shellNativeContract;
}

async function load(): Promise<void> {
    loading.value = true;
    try {
        releases.value = (await api.listDesktopReleases()).releases;
    } catch (error) {
        logger.warn("could not list desktop releases", error);
        problem.value = "Could not load the downloads.";
    } finally {
        loading.value = false;
    }
}

function megabytes(bytes: number): string {
    return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function published(release: DesktopRelease): string {
    return new Date(release.publishedAt).toLocaleDateString(undefined, { dateStyle: "medium" });
}

async function act(action: "check" | "download" | "install"): Promise<void> {
    busy.value = true;
    try {
        await desktopBridge()?.update?.({ action });
    } catch (error) {
        logger.warn("the updater refused", error);
    } finally {
        busy.value = false;
    }
}

/** One sentence per state, so the panel never shows a verb without a subject. */
const updateLine = computed<string>(() => {
    const state: UpdateState | undefined = desktopUpdate.value;
    switch (state?.state) {
        case "checking":
            return "Checking with the server…";
        case "current":
            return "This is the newest release the server has.";
        case "available":
            return `Version ${state.version} is available.`;
        case "downloading":
            return `Downloading ${state.version} — ${state.percent}%.`;
        case "ready":
            return `Version ${state.version} is ready to install.`;
        case "unsupported":
            return state.reason;
        case "failed":
            return state.message;
        default:
            return "";
    }
});

let stop: (() => void) | undefined;

onMounted(async () => {
    await load();
    if (isDesktop.value) {
        stop = refreshDesktopUpdate();
    }
});
onUnmounted(() => stop?.());
</script>

<template>
    <section class="flex flex-col gap-6" data-testid="downloads-section">
        <div>
            <h2 class="text-lg font-medium">Desktop app</h2>
            <p class="mt-1 text-sm text-muted-foreground">
                Note as an application, with an offline copy of what you use and a VPN to reach this server from outside
                the network.
            </p>
        </div>

        <!-- Desktop only: the same question the downloads answer, asked about this copy. -->
        <div v-if="isDesktop" class="flex flex-col gap-2 rounded-lg border p-4" data-testid="update-panel">
            <div class="flex items-center justify-between gap-3">
                <div class="min-w-0">
                    <div class="text-sm font-medium">This copy</div>
                    <div class="text-xs text-muted-foreground" data-testid="update-status">
                        {{ updateLine || "Ask the server whether there is a newer release." }}
                    </div>
                </div>
                <Button
                    v-if="desktopUpdate?.state === 'ready'"
                    size="sm"
                    :disabled="busy"
                    data-testid="update-install"
                    @click="act('install')"
                >
                    Restart and install
                </Button>
                <Button
                    v-else-if="desktopUpdate?.state === 'available'"
                    size="sm"
                    :disabled="busy"
                    data-testid="update-download"
                    @click="act('download')"
                >
                    <Download class="size-3.5" />
                    Download
                </Button>
                <Button
                    v-else
                    size="sm"
                    variant="outline"
                    :disabled="busy || desktopUpdate?.state === 'checking' || desktopUpdate?.state === 'downloading'"
                    data-testid="update-check"
                    @click="act('check')"
                >
                    <component
                        :is="busy || desktopUpdate?.state === 'checking' ? Loader2 : RefreshCw"
                        class="size-3.5"
                        :class="(busy || desktopUpdate?.state === 'checking') && 'animate-spin'"
                    />
                    Check for updates
                </Button>
            </div>
        </div>

        <div class="flex flex-col gap-2">
            <h3 class="text-sm font-medium">Downloads</h3>
            <p v-if="loading" class="text-xs text-muted-foreground">Loading…</p>
            <p v-else-if="problem" class="text-xs text-destructive">{{ problem }}</p>
            <p v-else-if="releases.length === 0" class="text-xs text-muted-foreground" data-testid="downloads-empty">
                This instance has no desktop releases yet. An administrator publishes them with
                <code class="font-mono">npm run desktop:publish</code>.
            </p>
            <a
                v-for="release in releases"
                v-else
                :key="release.id"
                class="flex items-center gap-3 rounded-md border px-3 py-2 hover:bg-accent hover:text-accent-foreground"
                :href="api.desktopDownloadUrl(release.platform, release.artifact.name)"
                :download="release.artifact.name"
                data-testid="download-row"
                :data-platform="release.platform"
            >
                <component :is="icons[release.platform]" class="size-4 shrink-0 text-muted-foreground" />
                <div class="min-w-0 flex-1">
                    <div class="truncate text-sm">
                        {{ releasePlatformLabels[release.platform] }} · {{ release.version }}
                    </div>
                    <div class="text-xs text-muted-foreground">
                        {{ megabytes(release.artifact.size) }} · published {{ published(release) }}
                        <template v-if="release.publishedBy"> by {{ release.publishedBy }}</template>
                        <span v-if="tooOld(release)" class="text-destructive"> · older than this server's shell </span>
                    </div>
                </div>
                <Download class="size-4 shrink-0 text-muted-foreground" />
            </a>
        </div>
    </section>
</template>
