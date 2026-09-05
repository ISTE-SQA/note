<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Progress } from "@note/ui/progress";
import { Label } from "@note/ui/label";
import { NumberInput } from "@note/ui/number-input";
import {
    formatBytes,
    loadOfflineState,
    loadOutbox,
    offlineBusy,
    offlineState,
    outboxCount,
    outboxItems,
    runSurvival,
    setOfflinePolicy,
    watchOutbox,
    type OfflinePolicy,
    type SurvivalAnswer
} from "@/lib/offline";
import { homeContainer } from "@/state/containers";
import { requestConfirmation } from "@/state/confirm";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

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

// `undefined` while the box is empty mid-edit; `chooseRecent` is what decides what an unanswered
// limit means, and it already did.
const limitGb = ref<number | undefined>(2);
const failure = ref<string | undefined>(undefined);

let stopWatching: (() => void) | undefined;
onUnmounted(() => stopWatching?.());

onMounted(async () => {
    stopWatching = watchOutbox();
    await loadOfflineState();
    // While there is anything to watch. `waiting` is included deliberately: the panel is counting
    // down to the moment it starts again, and stopping the poll there would freeze the number.
    polling = setInterval(() => {
        if (
            backfill.value?.state === "running" ||
            backfill.value?.state === "waiting" ||
            pluginCopy.value?.state === "copying" ||
            // `unknown` is included for the same reason `waiting` is: the first pass runs a few
            // seconds after the app starts, and somebody who opened this panel before it did would
            // otherwise sit in front of "checking…" for as long as they cared to look.
            pluginCopy.value?.state === "unknown" ||
            // A restore is one IPC call that may run for an hour; this is the only thing that draws it.
            survivalBusy.value
        ) {
            void loadOfflineState();
        }
    }, 2000);
    ticking = setInterval(() => (now.value = Date.now()), 1000);
    const policy = offlineState.value?.policy;
    if (policy?.mode === "recent") {
        limitGb.value = Math.max(0.1, Math.round((policy.limitBytes / 1e9) * 10) / 10);
    }
});

/**
 * Which of the three is chosen — **`undefined` until this machine has said**, which it is for the
 * first moment the panel is open.
 *
 * It used to fall back to `"recent"`, and that read as an answer: the panel opened with "What you
 * have opened" highlighted and its limit field showing, then both jumped the instant the real policy
 * arrived. Somebody watching that saw their setting change in front of them. A default is a sensible
 * thing to *apply* when nobody has chosen — it is not a sensible thing to *display* as though
 * somebody had, and the distinction is the whole of this bug.
 *
 * The wait is milliseconds, and it is the difference between a panel that settles and one that
 * appears to change its mind.
 */
const mode = computed(() => offlineState.value?.policy.mode);
const usage = computed(() => offlineState.value?.usage ?? { bytes: 0, rows: 0 });

/**
 * What is still moving between this machine and the server, in both directions.
 *
 * Two bars rather than a sentence, because both of these are *quantities* — a number of containers
 * still to come and a number of changes still to go — and a line of prose about a quantity is the
 * one shape that cannot be read at a glance. The first version of this said "Copying — 134
 * containers so far" and, when a pass gave up, "Paused after 134 containers", which named neither
 * how much was left nor what it was waiting for.
 */
const backfill = computed(() => offlineState.value?.backfill ?? undefined);

/**
 * Containers copied out of containers known. The denominator grows as the walk discovers more.
 *
 * **Every number here is checked before it is used, and that is not defensive habit.** The shell
 * updates itself from whichever server it is pointed at and the main process does not (ADR 0039), so
 * this component routinely runs against an app a few releases old — one that has never heard of
 * `discovered`. It shipped once without these guards and drew `0 of NaN` above a full bar, which is
 * the shape every "the app is older than the shell" bug takes.
 *
 * An unknown total is reported as a count with no bar rather than a bar with no meaning.
 */
const receiving = computed(() => {
    const progress = backfill.value;
    if (mode.value !== "all" || !progress) {
        return undefined;
    }
    const done = Number.isFinite(progress.containers) ? progress.containers : 0;
    const bytes = Number.isFinite(progress.bytes) ? progress.bytes : 0;
    // Absent is not zero. An older app sends no `discovered` at all, and falling back to the number
    // finished would draw a full bar reading "134 of 134" over a copy that has barely started.
    const known = Number.isFinite(progress.discovered) ? progress.discovered : undefined;
    const total = known === undefined ? 0 : Math.max(known, done);
    if (total === 0) {
        return { done, bytes };
    }
    return {
        done,
        total,
        percent: Math.min(100, Math.round((done / total) * 100)),
        bytes
    };
});

/**
 * The state under the receiving bar, in the words of whatever it is actually doing.
 *
 * `waiting` is the one worth spelling out: the walk spends the server's rate-limit budget and then
 * has to sit out the rest of the minute, which looks exactly like a stall unless it says so.
 */
const receivingNote = computed(() => {
    const progress = backfill.value;
    if (mode.value !== "all" || !progress) {
        return undefined;
    }
    if (progress.state === "waiting" && progress.resumesAt) {
        return `${progress.message ?? "Waiting."} Resuming in ${countdown.value}s.`;
    }
    if (progress.state === "done") {
        return "Everything this account can read is on this machine. It checks again when the app starts, and every few hours.";
    }
    if (progress.state === "running") {
        return undefined;
    }
    return progress.message;
});

/**
 * The plugins' own code (ADR 0105), which is a different question from the walk's.
 *
 * The walk says how much of the *content* is here. This says whether that content can be **opened**
 * with no server: a plugin's bundle arrives in pieces as the browser needs them, so a chunk nobody
 * has triggered — a language mode, a dialog behind a menu — was never in the copy, and the container
 * that needed it failed to load at exactly the moment nothing could fetch it.
 *
 * **Every case draws something.** This shell runs against whatever main process the person happens
 * to have installed (ADR 0039), so "the app did not say" is a real and common answer — and the first
 * version of this treated it the way it treated "nothing to report" and drew nothing at all. What
 * that looks like from the outside is a feature that was announced and is not there, which is the
 * bug report this line exists to prevent. An app that cannot answer is *named* as one.
 */
const pluginCopy = computed(() => {
    if (mode.value === "nothing" || !offlineState.value) {
        return undefined;
    }
    const progress = offlineState.value.plugins;
    // The field is absent, which is not the same as being zero: this app is older than this shell
    // and has never heard of copying plugin code. It is the one case with something to *do* about it.
    if (!progress) {
        return { state: "unsupported" as const };
    }
    const total = Number.isFinite(progress.total) ? progress.total : 0;
    const held = Number.isFinite(progress.held) ? progress.held : 0;
    if (progress.state === "unknown" || total === 0) {
        return { state: "unknown" as const };
    }
    return {
        state: progress.state,
        held,
        total,
        percent: Math.min(100, Math.round((held / total) * 100)),
        undeclared: Number.isFinite(progress.undeclared) ? progress.undeclared : 0,
        message: progress.message
    };
});

/**
 * The line under it, and the one the user asked for by name: *is it done*.
 *
 * "Complete" is said plainly and without a number, because the number is what somebody reads when
 * they are still waiting. A plugin that names no files is the one caveat that has to survive into
 * the sentence — nothing can be promised about a bundle that did not say what it is made of.
 */
const pluginCopyNote = computed(() => {
    const copy = pluginCopy.value;
    if (!copy) {
        return undefined;
    }
    if (copy.state === "unsupported") {
        return "This desktop app is older than the shell it is running and cannot copy plugin code. Update it under Desktop app, and it will fetch every plugin's files.";
    }
    if (copy.state === "unknown") {
        return "Checking what is here. It looks a few seconds after the app starts, and again every few minutes.";
    }
    if (copy.message) {
        return copy.message;
    }
    if (copy.state === "complete") {
        return copy.undeclared > 0
            ? `Every plugin's code is on this machine, except ${copy.undeclared} that do not list their files — those are here as far as they have been used.`
            : "Every plugin's code is on this machine, so what has been copied can be opened with no server.";
    }
    return "Fetching the parts of each plugin that are loaded on demand, before they are needed.";
});

/** Seconds until a waiting pass resumes, ticked so the number moves rather than sitting there. */
const now = ref(Date.now());
const countdown = computed(() => {
    const at = backfill.value?.resumesAt;
    return at ? Math.max(0, Math.round((Date.parse(at) - now.value) / 1000)) : 0;
});

/**
 * The other direction (ADR 0043): what this machine still owes the server.
 *
 * The total is the high-water mark of the current batch rather than a number the outbox keeps,
 * because "how much is left of what I queued" is a question about *this* run of sending and the
 * queue is emptied as it goes. It resets when nothing is waiting, which is when the batch is over.
 */
const sendHighWater = ref(0);
const sendRemaining = computed(() => outboxCount.value.waiting + outboxCount.value.failed);
watch(
    sendRemaining,
    (remaining) => {
        sendHighWater.value = remaining === 0 ? 0 : Math.max(sendHighWater.value, remaining);
    },
    { immediate: true }
);
const sending = computed(() => {
    if (sendHighWater.value === 0) {
        return undefined;
    }
    const done = sendHighWater.value - sendRemaining.value;
    return {
        done,
        total: sendHighWater.value,
        percent: Math.round((done / sendHighWater.value) * 100),
        failed: outboxCount.value.failed
    };
});

let polling: ReturnType<typeof setInterval> | undefined;
let ticking: ReturnType<typeof setInterval> | undefined;
onUnmounted(() => {
    clearInterval(polling);
    clearInterval(ticking);
});

async function choose(policy: OfflinePolicy): Promise<void> {
    failure.value = await setOfflinePolicy(policy);
}

async function chooseRecent(): Promise<void> {
    const asked = limitGb.value ?? 0;
    const gigabytes = Number.isFinite(asked) && asked > 0 ? asked : 2;
    limitGb.value = gigabytes;
    await choose({ mode: "recent", limitBytes: Math.round(gigabytes * 1e9) });
}

const survivalNote = ref<string | undefined>(undefined);
const survivalBusy = ref(false);

async function survival(action: string): Promise<void> {
    survivalBusy.value = true;
    survivalNote.value = undefined;
    try {
        const answer = await runSurvival({
            action,
            // **`homeContainer`, not the first root.** `roots()` happens to answer the private root
            // first and a list order is not a contract — `state/containers.ts` says so where it makes
            // the same distinction for the sidebar. Here the cost of being wrong is a whole snapshot
            // pushed into a folder somebody else shared, where ownership follows the tree (ADR 0116)
            // and every restored container would belong to them.
            ...(action === "restore" && { rootId: homeContainer.value?.id })
        });
        if (answer.cancelled) {
            return;
        }
        if (!answer.ok) {
            survivalNote.value = answer.message ?? "That did not work.";
            return;
        }
        if (answer.snapshot) {
            survivalNote.value = `Wrote ${answer.snapshot.containers} containers and ${answer.snapshot.documents} documents to ${answer.snapshot.directory}.`;
        } else if (answer.check) {
            const { checked, unreadable, documents, brokenDocuments } = answer.check;
            survivalNote.value =
                unreadable.length + brokenDocuments.length === 0
                    ? `Read back all ${checked} items and ${documents} documents. Nothing is damaged.`
                    : `${unreadable.length} items and ${brokenDocuments.length} documents could not be read.`;
        } else if (answer.restore) {
            survivalNote.value = restoreReport(answer.restore);
        }
    } finally {
        survivalBusy.value = false;
    }
}

/**
 * What a finished restore did, in the order somebody checks it.
 *
 * Containers, then the two halves that used to be silently missing — the documents and the files —
 * then what was somebody else's, then what went wrong **and why**. The reasons matter: a restore
 * fails per container, for reasons that are actionable one at a time ("A Wiki page cannot be put
 * inside a Directory"), and a bare count of failures is a number nobody can do anything with.
 */
function restoreReport(result: NonNullable<SurvivalAnswer["restore"]>): string {
    const { created, skipped, failed, damaged } = result;
    const parts = [`Restored ${created} containers (${skipped} were already there)`];
    // Absent means an app too old to have pushed them at all, which is not the same as none.
    if (typeof result.documents === "number") {
        parts.push(`${result.documents} documents`);
    }
    if (typeof result.files === "number") {
        parts.push(`${result.files} files`);
    }
    if (result.inherited) {
        parts.push(`${result.inherited} were shared with you by other people and are now yours`);
    }
    if (damaged.length > 0) {
        parts.push(`${damaged.length} files in the snapshot were damaged`);
    }
    const note = `${parts.join(", ")}.`;
    if (failed.length === 0) {
        return note;
    }
    const reasons = [...new Set(failed.map((failure) => failure.reason))].slice(0, 3);
    return `${note} ${failed.length} failed: ${reasons.join(" ")}`;
}

/**
 * A push that is still going, as a line under the buttons.
 *
 * It is read off the polled offline answer rather than pushed, and every number is checked before it
 * is used for the reason the receiving bar's are: this shell runs against installed apps that have
 * never heard of the field.
 */
const restoring = computed(() => {
    const progress = offlineState.value?.restore;
    if (!progress) {
        return undefined;
    }
    const done = Number.isFinite(progress.created + progress.skipped) ? progress.created + progress.skipped : 0;
    const total = Number.isFinite(progress.total) ? (progress.total ?? 0) : 0;
    const waiting = progress.waitingUntil
        ? Math.max(0, Math.round((Date.parse(progress.waitingUntil) - now.value) / 1000))
        : undefined;
    return {
        done,
        total,
        percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : undefined,
        // The server's write budget is a minute long and an instance is bigger than a minute, so a
        // restore that sits still is the ordinary case and has to say so.
        note: waiting !== undefined ? `Waiting for the server's limit — ${waiting}s.` : undefined
    };
});

async function restoreIntoServer(): Promise<void> {
    // Asked because it is a push into whatever server this app is currently pointed at, and the
    // person doing it has usually just changed that address — which is exactly when a mistake is
    // easiest and hardest to undo.
    const agreed = await requestConfirmation("Restore into this server?", {
        description:
            "Everything in a snapshot you choose is pushed into the server this app is signed in to, keeping the ids it had. Containers that already exist are left alone.",
        confirmLabel: "Restore"
    });
    if (agreed) {
        await survival("restore");
    }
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
                :disabled="mode === undefined || offlineBusy || offlineState?.available === false"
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
                    <NumberInput
                        id="offline-limit"
                        v-model="limitGb"
                        :min="0.1"
                        :step="0.5"
                        class="w-32"
                        data-testid="offline-limit"
                    />
                    <span class="text-sm text-muted-foreground">GB</span>
                </div>
            </div>
            <Button variant="secondary" :disabled="offlineBusy" data-testid="offline-apply" @click="chooseRecent">
                Apply
            </Button>
        </div>

        <!--
            The same rule as the three options above: nothing is said until this machine has said it.
            The fallback here reads "Using 0 B for 0 items on this machine", which is not a placeholder
            — it is a sentence claiming the copy is empty, shown to somebody whose copy is not.
        -->
        <p v-if="offlineState" class="text-sm text-muted-foreground" data-testid="offline-usage">
            Using {{ formatBytes(usage.bytes) }} for {{ usage.rows }} {{ usage.rows === 1 ? "item" : "items" }} on this
            machine.
        </p>

        <!--
            Whose copy it is (ADR 0112). A copy is kept per account and opens only for that account;
            another account signing in on this installation gets a copy of its own, and this one stays
            on the disk, closed, so it is still there as a backup when its owner comes back.
        -->
        <p v-if="offlineState?.account" class="text-xs text-muted-foreground" data-testid="offline-account">
            This copy belongs to {{ offlineState.account.email }}.
            <template v-if="offlineState.others">
                {{ offlineState.others }} other {{ offlineState.others === 1 ? "account keeps" : "accounts keep" }} a
                copy on this machine; each opens only for the account it belongs to, and signing out deletes none of
                them.
            </template>
        </p>

        <!--
            Both directions, as bars. "Everything" is the one setting whose whole point is work that
            happens later and elsewhere, and the outbox is the same thing pointing the other way; a
            setting like that with no measure under it is indistinguishable from one that does
            nothing, which is exactly how the missing walk went unnoticed for as long as it did.
        -->
        <div v-if="receiving || sending" class="flex flex-col gap-4" data-testid="offline-transfer">
            <div v-if="receiving" class="flex flex-col gap-1.5" data-testid="offline-receiving">
                <div class="flex items-baseline justify-between gap-3 text-sm">
                    <span class="font-medium">Copying from the server</span>
                    <span class="text-xs text-muted-foreground tabular-nums">
                        <template v-if="receiving.total">{{ receiving.done }} of {{ receiving.total }}</template>
                        <template v-else>{{ receiving.done }} copied</template>
                        <template v-if="receiving.bytes > 0">· {{ formatBytes(receiving.bytes) }}</template>
                    </span>
                </div>
                <!-- No bar without a denominator: an older app does not report one, and a bar drawn
                     against nothing is worse than no bar at all. -->
                <Progress v-if="receiving.percent !== undefined" :model-value="receiving.percent" />
                <p v-if="receivingNote" class="text-xs text-muted-foreground">
                    {{ receivingNote }}
                </p>
            </div>

            <div v-if="sending" class="flex flex-col gap-1.5" data-testid="offline-sending">
                <div class="flex items-baseline justify-between gap-3 text-sm">
                    <span class="font-medium">Sending to the server</span>
                    <span class="text-xs text-muted-foreground tabular-nums">
                        {{ sending.done }} of {{ sending.total }}
                    </span>
                </div>
                <Progress :model-value="sending.percent" />
                <p v-if="sending.failed > 0" class="text-xs text-destructive">
                    {{ sending.failed }} could not be sent. They are listed below.
                </p>
            </div>
        </div>

        <!--
            The plugins' code. Its own block rather than a third bar inside the transfer group: those
            two are about *this moment* — what is moving right now — and this is a standing statement
            about whether the app can be opened with no server, which is true or false while nothing
            is moving at all.
        -->
        <div v-if="pluginCopy" class="flex flex-col gap-1.5" data-testid="offline-plugins">
            <div class="flex items-baseline justify-between gap-3 text-sm">
                <span class="font-medium">Plugin code</span>
                <span class="text-xs text-muted-foreground tabular-nums" data-testid="offline-plugins-count">
                    <template v-if="pluginCopy.state === 'unsupported'">not in this app</template>
                    <template v-else-if="pluginCopy.state === 'unknown'">checking…</template>
                    <template v-else-if="pluginCopy.state === 'complete'">all {{ pluginCopy.total }} files</template>
                    <template v-else>{{ pluginCopy.held }} of {{ pluginCopy.total }} files</template>
                </span>
            </div>
            <Progress
                v-if="pluginCopy.state === 'copying' || pluginCopy.state === 'incomplete'"
                :model-value="pluginCopy.percent"
            />
            <p class="text-xs text-muted-foreground" data-testid="offline-plugins-note">
                {{ pluginCopyNote }}
            </p>
        </div>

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
                    <p v-if="item.failure" class="truncate text-xs text-destructive">
                        {{ item.failure }}
                    </p>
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
            The two things the copy is actually for (ADR 0045): a server that is down for days, which
            needs nothing but the copy working, and a server that is not coming back, which needs
            these.
        -->
        <div class="flex flex-col gap-2 border-t pt-4">
            <h3 class="text-sm font-semibold">If the server does not come back</h3>
            <p class="text-xs text-muted-foreground">
                A snapshot writes everything here into a folder — the documents as their exact bytes and again as plain
                text, so what is in them outlives this software. It can be pushed into a fresh installation later, with
                the ids it had.
            </p>
            <div class="flex flex-wrap gap-2">
                <Button
                    variant="secondary"
                    size="sm"
                    :disabled="survivalBusy"
                    data-testid="offline-snapshot"
                    @click="survival('snapshot')"
                >
                    Write a snapshot
                </Button>
                <Button
                    variant="secondary"
                    size="sm"
                    :disabled="survivalBusy"
                    data-testid="offline-check"
                    @click="survival('check')"
                >
                    Check this copy
                </Button>
                <Button
                    variant="ghost"
                    size="sm"
                    :disabled="survivalBusy"
                    data-testid="offline-restore"
                    @click="restoreIntoServer"
                >
                    Restore into this server…
                </Button>
            </div>
            <div v-if="restoring" class="flex flex-col gap-1" data-testid="offline-restore-progress">
                <Progress v-if="restoring.percent !== undefined" :model-value="restoring.percent" class="h-1" />
                <p class="text-xs text-muted-foreground">
                    Restoring — {{ restoring.done }}{{ restoring.total ? ` of ${restoring.total}` : "" }} containers.
                    {{ restoring.note ?? "" }}
                </p>
            </div>
            <p v-if="survivalNote" class="text-xs text-muted-foreground" data-testid="offline-survival-note">
                {{ survivalNote }}
            </p>
        </div>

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
