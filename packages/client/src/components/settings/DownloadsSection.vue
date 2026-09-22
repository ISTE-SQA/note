<script setup lang="ts">
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import {
    desktopBridge,
    desktopCanQuit,
    desktopUpdate,
    desktopVersion,
    quitDesktop,
    refreshDesktopUpdate,
    type UpdateState
} from "@/lib/desktop-update";
import { shellNativeContract } from "@/lib/native-contract";
import { runningOnAndroid } from "@/lib/window-controls";
import { reachability } from "@/state/reachability";
import { Button } from "@note/ui/button";
import { Progress } from "@note/ui/progress";
import { releasePlatformLabels, type DesktopRelease, type ReleasePlatform } from "@note/protocol";
import { Apple, Download, Loader2, Monitor, Power, RefreshCw, Smartphone, Terminal } from "@lucide/vue";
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
    "mac-arm64": Apple,
    // The APK, which is a download and never an update: Android installs it, and a phone already
    // holding an older one needs the same signing key or it refuses (ADR 0212).
    android: Smartphone
};

// The updater and the quit button are a computer's: the Android app is updated by installing it and
// is stopped by Android (ADR 0211), so on a phone this section is only the list of downloads.
const isDesktop = computed(() => desktopBridge()?.desktop === true && !runningOnAndroid());

/**
 * Whether the button below can quit this app, or only say where to. Closing the window hides Note to
 * the tray, so this is the one place inside the app that stops it; an app older than the bridge
 * method still has the tray's own "Quit Note".
 */
const canQuit = desktopCanQuit() === true;

/**
 * The version this copy is running.
 *
 * The panel could not say it before, which is a strange thing for the one place in the product whose
 * subject is "this copy" — and it is the only way to see that an update that installed itself while
 * nobody was watching actually happened.
 */
const version = ref<string | undefined>(undefined);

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

/**
 * One sentence per state, so the panel never shows a verb without a subject.
 *
 * Every one of these describes something happening on its own (ADR 0104). There is no state whose
 * sentence asks for a click: `available` is momentary because the download starts itself, and `ready`
 * says when it will be installed rather than offering to install it. The panel is a report.
 */
/**
 * Whether asking is even possible.
 *
 * Every one of the states below is about a conversation with the server, and offline there is no
 * conversation to have. Leaving the button live produced the worst kind of wrong answer: the app
 * records a bearer only from a request the window actually made through the proxy, and an *offline*
 * session token is deliberately not recorded (`origin.ts` — a placeholder must never be presented to
 * the release feed), so a copy that started offline has never had one and the check returned "Sign in
 * first" to somebody who was signed in and looking at their own workspace.
 */
const offline = computed(() => reachability.value === "offline");

const updateLine = computed<string>(() => {
    const state: UpdateState | undefined = desktopUpdate.value;
    // Except for the two that are about bytes already on this machine, which stay true with the
    // network gone — and `ready` in particular is the one sentence here somebody may be waiting for.
    if (offline.value && state?.state !== "ready" && state?.state !== "downloading") {
        return "Offline — updates resume when this machine can reach the server.";
    }
    switch (state?.state) {
        case "checking":
            return "Checking with the server…";
        case "current":
            return "Up to date.";
        case "available":
            return `Version ${state.version} — starting the download.`;
        case "downloading":
            return `Downloading version ${state.version} — ${state.percent}%.`;
        case "ready":
            return `Version ${state.version} is downloaded, and installs the next time you close Note.`;
        case "unsupported":
            return state.reason;
        case "failed":
            return state.message;
        default:
            return "Note keeps itself up to date in the background.";
    }
});

/** Something is happening on its own, so there is nothing to offer and nothing to ask. */
const working = computed(
    () =>
        desktopUpdate.value?.state === "checking" ||
        desktopUpdate.value?.state === "available" ||
        desktopUpdate.value?.state === "downloading"
);

/**
 * The download, as a quantity.
 *
 * A percentage in a sentence is a number somebody has to read; the same number as a bar is a glance.
 * The offline copy beside this one learned that the hard way (ADR 0103) and this is the same lesson,
 * on the one state here that has a denominator.
 */
const downloading = computed(() => (desktopUpdate.value?.state === "downloading" ? desktopUpdate.value : undefined));

let stop: (() => void) | undefined;

onMounted(async () => {
    await load();
    if (isDesktop.value) {
        version.value = await desktopVersion();
        // Opening this panel checks: the downloads below are always current, and the line above them
        // must not contradict them until somebody presses a button. Not offline, where the main
        // process could only answer that it cannot ask.
        stop = refreshDesktopUpdate({ check: !offline.value });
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
                the network. It updates itself from this server; nothing has to be reinstalled.
            </p>
        </div>

        <!--
            Desktop only: the same question the downloads answer, asked about this copy.

            Nothing here is required. The app checks, downloads and installs on its own (ADR 0104), so
            this panel exists to say what it is doing and to offer the one thing impatience wants — not
            to install, which happens anyway, but to have it happen *now* instead of at the next close.
        -->
        <div v-if="isDesktop" class="flex flex-col gap-2 rounded-lg border p-4" data-testid="update-panel">
            <div class="flex items-center justify-between gap-3">
                <div class="min-w-0">
                    <div class="text-sm font-medium" data-testid="update-title">
                        This copy
                        <!-- Absent rather than "unknown": an app too old to answer should read as a
                             panel that does not mention the version, not as one reporting a fault. -->
                        <span v-if="version" class="font-normal text-muted-foreground">· version {{ version }}</span>
                    </div>
                    <div class="text-xs text-muted-foreground" data-testid="update-status">
                        {{ updateLine }}
                    </div>
                </div>
                <Button
                    v-if="desktopUpdate?.state === 'ready'"
                    size="sm"
                    :disabled="busy"
                    data-testid="update-install"
                    @click="act('install')"
                >
                    Restart now
                </Button>
                <!--
                    Hidden while something is happening rather than disabled: a button that says
                    "check for updates" beside a line saying "downloading — 40%" is asking a question
                    that has visibly been answered.
                -->
                <!--
                    Disabled offline rather than hidden: the button is how somebody learns this panel
                    has a check in it at all, and a control that vanishes reads as a feature that was
                    removed. The line beneath it says why it cannot be pressed.
                -->
                <Button
                    v-else-if="!working"
                    size="sm"
                    variant="outline"
                    :disabled="busy || offline"
                    data-testid="update-check"
                    @click="act('check')"
                >
                    <component :is="busy ? Loader2 : RefreshCw" class="size-3.5" :class="busy && 'animate-spin'" />
                    Check now
                </Button>
            </div>
            <Progress
                v-if="downloading"
                :model-value="downloading.percent"
                class="h-1.5"
                data-testid="update-progress"
            />
        </div>

        <!--
            Closing the window keeps Note running in the background, so notifications still arrive
            (ADR 0053). This is the way to stop it entirely without hunting for the tray icon.
        -->
        <div
            v-if="isDesktop"
            class="flex items-center justify-between gap-3 rounded-lg border p-4"
            data-testid="quit-panel"
        >
            <div class="min-w-0">
                <div class="text-sm font-medium">Quit Note</div>
                <div class="text-xs text-muted-foreground" data-testid="quit-status">
                    <template v-if="canQuit">
                        Closing the window keeps Note running in the background. Quitting closes every window and stops
                        it completely, until you open it again.
                    </template>
                    <template v-else>
                        Closing the window keeps Note running in the background. This version of the app quits from its
                        icon in the notification area — right-click it and choose Quit Note.
                    </template>
                </div>
            </div>
            <Button v-if="canQuit" size="sm" variant="outline" data-testid="quit-app" @click="quitDesktop()">
                <Power class="size-3.5" />
                Quit Note
            </Button>
        </div>

        <div class="flex flex-col gap-2">
            <h3 class="text-sm font-medium">Downloads</h3>
            <p v-if="loading" class="text-xs text-muted-foreground">Loading…</p>
            <p v-else-if="problem" class="select-text text-xs text-destructive">{{ problem }}</p>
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
