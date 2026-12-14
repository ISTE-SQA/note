<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Progress } from "@note/ui/progress";
import { Label } from "@note/ui/label";
import { NumberInput } from "@note/ui/number-input";
import { Switch } from "@note/ui/switch";
import {
    describeCopy,
    formatBytes,
    loadOfflineState,
    loadOutbox,
    offlineBusy,
    offlineState,
    outboxCount,
    outboxItems,
    runSurvival,
    setMeteredSync,
    setOfflinePolicy,
    watchOutbox,
    type OfflinePolicy,
    type SurvivalAnswer
} from "@/lib/offline";
import { ChevronDown, ChevronRight } from "@lucide/vue";
import { runningOnAndroid } from "@/lib/window-controls";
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
    /*
     * **Always, while this panel is open** — faster while something is moving.
     *
     * It used to poll only when the state it had already fetched said something was happening, which
     * cannot see a pass that *starts*: the plugin timer fires every five minutes and a change on the
     * server can begin a walk at any moment, and both of those are precisely what somebody with this
     * panel open is waiting to see. The panel went on showing "complete" until it was closed and
     * reopened, which reads as a copy that has stopped.
     *
     * One IPC call every few seconds, against a process that is already answering the window's
     * requests. `waiting` is included in the fast case deliberately: the panel is counting down to
     * the moment the walk starts again, and a slow poll there would make the number jump.
     */
    let tick = 0;
    polling = setInterval(() => {
        tick += 1;
        const moving =
            backfill.value?.state === "running" ||
            backfill.value?.state === "waiting" ||
            pluginCopy.value?.state === "copying" ||
            pluginCopy.value?.state === "unknown" ||
            // A pass that is looking rather than fetching: `state` can be `complete` throughout, and
            // the phase line is the only thing moving.
            offlineState.value?.plugins?.phase !== undefined ||
            outboxCount.value.waiting > 0 ||
            // A restore is one IPC call that may run for an hour; this is the only thing that draws it.
            survivalBusy.value;
        if (moving || tick % 3 === 0) {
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
 * **A walk that has discovered nothing yet gets a count and no bar**, which is the same rule that
 * used to cover an app too old to report a denominator: a bar drawn against nothing is worse than no
 * bar at all. The guards that made every number safe against such an app are gone with 1.0.0 (ADR
 * 0130) — the shell is refused by anything older — but the shape they protected against is worth
 * remembering: it shipped once as `0 of NaN` above a full bar.
 */
/*
 * **Either queue is a reason to draw this section.**
 *
 * This used to require `backfill`, which is the *walk's* progress — so on a machine whose rows came
 * over the container push (ADR 0103) rather than over a walk, the whole block was hidden, and the
 * file bar inside it could not render however many files were in flight. The rows and the bytes are
 * two queues and only one of them was allowed to open the section.
 */
const receiving = computed(() => {
    const progress = backfill.value;
    if (mode.value !== "all") {
        return undefined;
    }
    if (!progress) {
        return files.value && (files.value.waiting > 0 || files.value.copied > 0) ? { done: 0, bytes: 0 } : undefined;
    }
    const done = progress.containers;
    const bytes = progress.bytes;
    // Never less than what is finished: a pass that discovers as it goes would otherwise draw a bar
    // over 100% for as long as the two numbers disagree.
    const total = Math.max(progress.discovered, done);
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

/** How much, how big, how fast — as one string, so the separators keep their spaces. */
const receivingCount = computed(() => {
    const progress = receiving.value;
    if (!progress) {
        return "";
    }
    /*
     * **No ratio here either.** `receiving.total` is `Math.max(discovered, done)`, so on a first copy
     * it is `done` — and this line read "10111 of 10111" beside a bar that had already stopped
     * claiming one. The counts and the rate are what this corner is for; how much is left is not
     * something either number knows.
     */
    const parts = [`${progress.done} containers`];
    if (progress.bytes > 0) {
        parts.push(formatBytes(progress.bytes));
    }
    // Only once it means something: a rate computed over two seconds of listings is noise, and a
    // number that flickers between 0 and 4 kB/s reads as a copy that is barely moving.
    if (rate.value !== undefined && rate.value > 1024) {
        parts.push(`${formatBytes(rate.value)}/s`);
    }
    return parts.join(" · ");
});

/**
 * Where the copy stands, in words — the half of this panel that was missing.
 *
 * Two states had nothing to say and both of them matter. A pass that has just been **started**
 * reports `running` with every counter at zero, so the panel drew a heading, "0 copied" and an empty
 * space for as long as the first request took; and a pass that has **finished** drew a bar at 100%,
 * which is a picture of a copy that is nearly done rather than one that is. See `describeCopy`, which
 * owns the sentences and is tested against each state.
 *
 * `now` is a dependency on purpose: the waiting countdown ticks off the same second timer the restore
 * progress uses, so the number moves rather than sitting where the last poll left it.
 */
const copyStatus = computed(() =>
    mode.value === "all" ? describeCopy(backfill.value, { files: files.value, now: now.value }) : undefined
);

/**
 * The files, which are the other half of the copy and finish later (ADR 0103).
 *
 * **Handed to `describeCopy` rather than drawn beside it**, which is the correction. This was a line
 * of its own under the rows' own sentence, and the two were independently true and jointly
 * misleading: the rows finish first, so "Finished — everything this account can read is on this
 * machine" sat above "Files: 812 still to come". Completeness is a claim about the pair, so one
 * function makes it and this panel draws what it says.
 *
 * **Absent means the app cannot say**, which is not the same as none: an installed main process older
 * than this field sends nothing, and the finished sentence now admits that rather than implying a yes
 * (CLAUDE.md, "Releasing").
 */
const files = computed(() => {
    const progress = offlineState.value?.files;
    return progress && mode.value !== "nothing" ? progress : undefined;
});

/**
 * How fast it is going, from the poll rather than from a field.
 *
 * Bytes are cumulative and the panel already samples them every two seconds, so a rate costs one
 * remembered sample and no IPC at all. It is the number that answers "will this finish tonight",
 * which neither a count nor a percentage does when the denominator is still growing.
 */
const sample = ref<{ at: number; bytes: number } | undefined>(undefined);
const rate = ref<number | undefined>(undefined);
watch(
    () => backfill.value?.bytes,
    (bytes) => {
        if (bytes === undefined || backfill.value?.state !== "running") {
            sample.value = undefined;
            rate.value = undefined;
            return;
        }
        const last = sample.value;
        const at = Date.now();
        if (last && at > last.at && bytes >= last.bytes) {
            const perSecond = ((bytes - last.bytes) * 1000) / (at - last.at);
            // Smoothed, because a pass that spends a second on listings and a second on a blob would
            // otherwise flick between nothing and megabytes.
            rate.value = rate.value === undefined ? perSecond : rate.value * 0.6 + perSecond * 0.4;
        }
        sample.value = { at, bytes };
    }
);

/**
 * Where the window's own code came from, which nothing has ever said out loud (ADR 0002).
 *
 * The app prefers the shell the server is serving and keeps a copy; a launch either confirms that
 * copy is the build the server has — one request, and then every file off the disk — or fetches the
 * index, or cannot ask at all. All three look identical from inside the window, and the third is the
 * one somebody is trying to diagnose when they open this panel.
 *
 * **Absent means the app is older than this field**, which is a different sentence from any of the
 * states and is said as one. The rule is CLAUDE.md's: an IPC field added after a release is optional
 * for ever, and the shell reaches every installed app on its next launch while the main process does
 * not.
 */
const shell = computed(() => offlineState.value?.shell);

const shellSource = computed(() => {
    const report = shell.value;
    if (!report) {
        return undefined;
    }
    if (report.refused) {
        return "the installer's copy";
    }
    return {
        server: "from the server",
        cache: "from this machine",
        bundled: "the installer's copy",
        development: "live from a development server"
    }[report.source];
});

/**
 * The sentence under it: which build, when it was checked, and what this launch actually fetched.
 *
 * The counters are the point. "Cached" is a claim about traffic that nobody could see, and a copy
 * that is silently re-fetching every file on every launch — a server that declares no build, so
 * nothing can be trusted by name — looks exactly like one that is not.
 */
const shellNote = computed(() => {
    const report = shell.value;
    if (!report) {
        return "This app is older than this panel and cannot say where its shell came from.";
    }
    if (report.refused) {
        return `This server's shell needs desktop app ${report.refused.needs} and this one offers ${report.refused.have}, so the installed build is being used. Installing the new version fixes it.`;
    }
    if (report.source === "development") {
        return "A development shell is served live and never kept, so this app cannot open without that server.";
    }
    const parts: string[] = [];
    if (report.build) {
        parts.push(`Build ${report.build.slice(0, 8)}${report.trusted ? ", which is the copy on this machine" : ""}`);
    }
    if (report.cached.files > 0) {
        parts.push(`${report.cached.files} files kept here, ${formatBytes(report.cached.bytes)}`);
    }
    const served = report.served;
    const total = served.cache + served.server + served.bundled;
    if (total > 0) {
        // Only the ones that answered anything: three zeroes read as a fault rather than as a launch
        // that has not needed much yet.
        const from = [
            served.cache > 0 && `${served.cache} from here`,
            served.server > 0 && `${served.server} from the server`,
            served.bundled > 0 && `${served.bundled} from the installer`
        ].filter((one): one is string => typeof one === "string");
        parts.push(`this launch has served ${from.join(", ")}`);
    }
    const sentence = parts.length > 0 ? `${parts.join(" · ")}.` : undefined;
    return report.message ? [sentence, report.message].filter(Boolean).join(" ") : sentence;
});

/**
 * The plugins' own code (ADR 0102), which is a different question from the walk's.
 *
 * The walk says how much of the *content* is here. This says whether that content can be **opened**
 * with no server: a plugin's bundle arrives in pieces as the browser needs them, so a chunk nobody
 * has triggered — a language mode, a dialog behind a menu — was never in the copy, and the container
 * that needed it failed to load at exactly the moment nothing could fetch it.
 *
 * **Every case draws something.** This shell runs against whatever main process the person happens
 * to have installed (ADR 0002), so "the app did not say" is a real and common answer — and the first
 * version of this treated it the way it treated "nothing to report" and drew nothing at all. What
 * that looks like from the outside is a feature that was announced and is not there, which is the
 * bug report this line exists to prevent. An app that cannot answer is *named* as one.
 */
const pluginCopy = computed(() => {
    if (mode.value === "nothing" || !offlineState.value) {
        return undefined;
    }
    const progress = offlineState.value.plugins;
    // Null while no copy is open — no store, so nothing has looked and there is nothing to report.
    // Until 1.0.0 this was also how an app too old to copy plugin code answered, and the panel had a
    // fourth state saying so (ADR 0130).
    if (!progress) {
        return undefined;
    }
    if (progress.state === "unknown" || progress.total === 0) {
        return { state: "unknown" as const };
    }
    return {
        state: progress.state,
        held: progress.held,
        total: progress.total,
        percent: Math.min(100, Math.round((progress.held / progress.total) * 100)),
        undeclared: progress.undeclared,
        message: progress.message
    };
});

/**
 * What the pass is doing at this moment, which is not what `state` says.
 *
 * `state` is about this machine — has it got everything — and stands still for minutes at a time.
 * This is the work: asking, comparing fifteen fingerprints, fetching one named plugin. A copy that
 * is complete and checking anyway is the ordinary case (ADR 0102) and used to be indistinguishable
 * from one that had stopped.
 */
const pluginActivity = computed(() => {
    const progress = offlineState.value?.plugins;
    if (!progress?.phase) {
        return undefined;
    }
    if (progress.phase === "fetching" && progress.current) {
        const { name, done, total } = progress.current;
        return `Fetching ${name} — ${done} of ${total} files.`;
    }
    return {
        asking: "Asking the server what the plugins are made of.",
        comparing: "Comparing what came back with what is here.",
        fetching: "Fetching what has changed.",
        pruning: "Dropping the files an upgrade superseded."
    }[progress.phase];
});

/**
 * The pass's own arithmetic, said in a sentence: how many bundles it asked about and how many moved.
 *
 * This is ADR 0102 made visible. "Checked 15 plugins; none had changed" is the cheap path working,
 * and it is the difference between a copy that is idle and one that is idle *because there is
 * nothing to do* — which, before this line, nothing on screen distinguished.
 */
const pluginChecked = computed(() => {
    const checked = offlineState.value?.plugins?.checked;
    if (!checked || checked.plugins === 0) {
        return undefined;
    }
    const moved =
        checked.moved === 0 ? "none had changed" : `${checked.moved} ${checked.moved === 1 ? "has" : "have"} new code`;
    return `Checked ${checked.plugins} ${checked.plugins === 1 ? "plugin" : "plugins"}; ${moved}.`;
});

/** One row per plugin — the question a total can never answer, which is *which* one is missing. */
const pluginBundles = computed(() => offlineState.value?.plugins?.bundles ?? []);
const missingBundles = computed(() => pluginBundles.value.filter((bundle) => bundle.held < bundle.files));
const showAllBundles = ref(false);
/** Incomplete ones are always shown; the rest are behind the toggle, because fifteen rows is a list. */
const listedBundles = computed(() => (showAllBundles.value ? pluginBundles.value : missingBundles.value));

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
    if (copy.state === "unknown") {
        return "Checking what is here. It looks a few seconds after the app starts, and again every few minutes.";
    }
    if (copy.message) {
        return copy.message;
    }
    if (copy.state === "complete") {
        if (copy.undeclared === 0) {
            return "Every plugin's code is on this machine, so what has been copied can be opened with no server.";
        }
        return copy.undeclared === 1
            ? "Every plugin's code is on this machine, except one that does not list its files — that one is here as far as it has been used."
            : `Every plugin's code is on this machine, except ${copy.undeclared} that do not list their files — those are here as far as they have been used.`;
    }
    return "Fetching the parts of each plugin that are loaded on demand, before they are needed.";
});

/**
 * The second hand this panel reads its own clock from.
 *
 * Three things count against it: a waiting pass counting down to its resume, a restore counting down
 * to the same thing, and the minute a finished send is announced for. `describeCopy` takes it as an
 * argument rather than reading `Date.now()` itself, which is what makes those sentences testable.
 */
const now = ref(Date.now());

/**
 * The other direction (ADR 0042): what this machine still owes the server.
 *
 * The total is the high-water mark of the current batch rather than a number the outbox keeps,
 * because "how much is left of what I queued" is a question about *this* run of sending and the
 * queue is emptied as it goes. It resets when nothing is waiting, which is when the batch is over.
 */
const sendHighWater = ref(0);
const sendRemaining = computed(() => outboxCount.value.waiting + outboxCount.value.failed);
/**
 * What the batch that has just finished was, and when — so the send can say it is done.
 *
 * The receiving side had this problem and had it worse; this side had it invisibly. `sendHighWater`
 * resets the moment the queue empties, which takes the whole block off the screen, so the last thing
 * anybody saw of a send was a bar part way along and then nothing. Held for a minute rather than for
 * ever, because "your changes went" is news and the standing fact is the empty queue.
 */
const sentAt = ref<{ count: number; at: number } | undefined>(undefined);
const justSent = computed(() =>
    sentAt.value && now.value - sentAt.value.at < 60_000 ? { count: sentAt.value.count } : undefined
);
watch(
    sendRemaining,
    (remaining, before) => {
        if (remaining === 0 && (before ?? 0) > 0 && outboxCount.value.failed === 0) {
            sentAt.value = { count: sendHighWater.value, at: Date.now() };
        }
        sendHighWater.value = remaining === 0 ? 0 : Math.max(sendHighWater.value, remaining);
    },
    { immediate: true }
);
const sending = computed(() => {
    if (sendHighWater.value === 0) {
        return undefined;
    }
    const done = sendHighWater.value - sendRemaining.value;
    // Which one is actually in flight. The queue goes out oldest first and stops at the first item
    // that cannot leave, so this is both "what is happening" and, when it sits still, "what it is
    // stuck on".
    const inFlight = outboxItems.value.find((item) => item.state === "sending");
    return {
        done,
        total: sendHighWater.value,
        percent: Math.round((done / sendHighWater.value) * 100),
        failed: outboxCount.value.failed,
        ...(inFlight && { now: inFlight.label })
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

/**
 * Whether this app can write the copy out and read it back (ADR 0045). The Android app cannot — a
 * snapshot is a folder the person picks, and Android's picker hands back no path (ADR 0211) — and
 * leaves `survival` off its bridge, which is how this section learns to leave it out.
 */
const canSurvive = typeof (globalThis as { note?: { survival?: unknown } }).note?.survival === "function";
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
            // pushed into a folder somebody else shared, where ownership follows the tree (ADR 0112)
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
 * It is read off the polled offline answer rather than pushed: the push is one IPC call that may run
 * for an hour, and a bridge method to report it would have cost a raised native contract.
 */
const restoring = computed(() => {
    const progress = offlineState.value?.restore;
    if (!progress) {
        return undefined;
    }
    const done = progress.created + progress.skipped;
    const total = progress.total;
    const waiting = progress.waitingUntil
        ? Math.max(0, Math.round((Date.parse(progress.waitingUntil) - now.value) / 1000))
        : undefined;
    const at = progress.current;
    return {
        done,
        total,
        percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : undefined,
        // The server's write budget is a minute long and an instance is bigger than a minute, so a
        // restore that sits still is the ordinary case and has to say so.
        note:
            waiting !== undefined
                ? `Waiting for the server's limit — ${waiting}s.`
                : at
                  ? `${at.step === "files" ? "Sending the files of" : "Pushing"} “${at.title ?? at.id}”.`
                  : undefined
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

/**
 * Background copying on a metered connection (ADR 0211). Off unless somebody turns it on: a phone
 * filling its copy over a data plan the first time it leaves Wi-Fi has spent money nobody agreed to.
 * What is opened is always fetched — this holds back only the copying nobody is waiting for.
 */
const metered = computed(() => offlineState.value?.metered);
/** On a phone the switch also decides whether a closed app is online at all (ADR 0211). */
const onAndroid = runningOnAndroid();
const meteredNote = computed(() => {
    const state = metered.value;
    if (!state) {
        return undefined;
    }
    if (state.paused) {
        return "This connection is metered, so copying waits for one that is not.";
    }
    if (state.now === true) {
        return "This connection is metered, and copying goes on anyway.";
    }
    return undefined;
});

async function toggleMetered(allowed: boolean): Promise<void> {
    failure.value = await setMeteredSync(allowed);
}

/** Local time, because "when did I write this" is a question about where the person was. */
function when(at: number): string {
    return new Date(at).toLocaleString();
}

const options = [
    {
        mode: "nothing" as const,
        title: "Nothing",
        detail: "Nothing is kept for working offline: what you open comes from the server. The list of items and its search index still stay here, encrypted, so the app can draw and search them."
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
        <!-- A part of Settings → Storage since ADR 0163, so a sub-heading rather than a page title. -->
        <div>
            <h3 class="text-base font-semibold">Offline copy</h3>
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

        <div v-if="metered && mode !== 'nothing'" class="flex items-start gap-3" data-testid="offline-metered">
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                <Label for="offline-metered">Sync over metered connections</Label>
                <span class="text-xs text-muted-foreground">
                    Keep copying in the background on mobile data or a hotspot. What you open is always fetched.
                </span>
                <span v-if="onAndroid" class="text-xs text-muted-foreground" data-testid="offline-metered-closed">
                    While it is off, Note uses no mobile data at all once closed. Notifications still arrive.
                </span>
                <span v-if="meteredNote" class="text-xs text-muted-foreground" data-testid="offline-metered-note">
                    {{ meteredNote }}
                </span>
            </div>
            <Switch
                id="offline-metered"
                :model-value="metered.allowed"
                :disabled="offlineBusy"
                @update:model-value="toggleMetered($event)"
            />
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
        <div v-if="receiving || sending || justSent" class="flex flex-col gap-4" data-testid="offline-transfer">
            <div v-if="receiving" class="flex flex-col gap-1.5" data-testid="offline-receiving">
                <div class="flex items-baseline justify-between gap-3 text-sm">
                    <span class="font-medium">Copying from the server</span>
                    <!-- The counts while there is something to count, and the stage's own word when
                         there is not: a corner reading "0 copied" is what a pass in its first second
                         and a pass that has just finished both used to show.
                         One string rather than three adjacent templates: Vue collapses the
                         whitespace between them, so the separators came out as "9677· 48 MB". -->
                    <span class="text-xs text-muted-foreground tabular-nums" data-testid="offline-receiving-count">{{
                        copyStatus?.moving && receiving.total ? receivingCount : copyStatus?.label
                    }}</span>
                </div>
                <!--
                    The sentence, always. It is the thing that was missing: a stage with no numbers
                    drew nothing at all, so switching the setting on and waiting for the first answer
                    looked exactly like a setting that did nothing.
                -->
                <p
                    v-if="copyStatus"
                    class="text-sm"
                    :class="copyStatus.stage === 'failed' ? 'text-destructive' : 'text-foreground'"
                    :data-stage="copyStatus.stage"
                    data-testid="offline-receiving-status"
                >
                    {{ copyStatus.headline }}
                </p>
                <!--
                    One bar per queue, and each one only while it is moving and has a denominator
                    (`barsFor` decides both). A bar at 100% is a picture of a copy that is nearly
                    done; a copy that *is* done says so in the sentence above and draws nothing.

                    Two of them because they are two queues that finish at different times — the rows
                    over the container push, the bytes over the file push — and the panel that drew
                    only the first announced a finished copy over files that were still arriving.
                -->
                <div
                    v-for="bar in copyStatus?.bars ?? []"
                    :key="bar.kind"
                    class="flex flex-col gap-1"
                    :data-testid="`offline-receiving-bar-${bar.kind}`"
                >
                    <div class="flex items-baseline justify-between gap-3">
                        <span class="text-xs text-muted-foreground">{{ bar.label }}</span>
                        <span class="text-xs text-muted-foreground tabular-nums">{{ bar.count }}</span>
                    </div>
                    <!--
                        A real ratio when one is known, and an indeterminate stripe when it is not —
                        never `Progress` at a made-up number. `discovered` is what the pass has heard
                        of rather than a total (it equals `containers` for the whole of a first copy),
                        so a bar drawn from it starts full and stays there. A bar with no denominator
                        should show that something is moving and claim nothing else.
                    -->
                    <Progress v-if="bar.percent !== undefined" :model-value="bar.percent" />
                    <!--
                        And **no track at all** when there is no fraction to put in one. The row keeps
                        its place for the whole sync — it is the count that reports — but an empty
                        track reads as "nothing done" and a full one as "finished", and on a first
                        copy both were shown at once, each wrong in the opposite direction.
                    -->
                </div>
                <p
                    v-if="copyStatus?.detail"
                    class="text-xs text-muted-foreground"
                    data-testid="offline-receiving-detail"
                >
                    {{ copyStatus.detail }}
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
                <p v-if="sending.now" class="text-xs text-muted-foreground" data-testid="offline-sending-now">
                    Sending {{ sending.now }}.
                </p>
                <p v-if="sending.failed > 0" class="text-xs text-destructive">
                    {{ sending.failed }} could not be sent. They are listed below.
                </p>
            </div>

            <!--
                And the other direction saying it is finished, which it never did: the block simply
                vanished when the queue emptied, so the last thing anybody saw of a send was a bar
                part way along. Kept for a minute, because it is news rather than a standing fact.
            -->
            <p v-if="!sending && justSent" class="text-sm" data-testid="offline-sending-done">
                Everything this machine had queued has been sent — {{ justSent.count }}
                {{ justSent.count === 1 ? "change" : "changes" }}.
            </p>
        </div>

        <!--
            The code this application runs, both halves of it. Its own block rather than a third bar
            inside the transfer group: those two are about *this moment* — what is moving right now —
            and this is a standing statement about whether the app can be opened with no server, which
            is true or false while nothing is moving at all.

            Two rows, because they fail separately and for different reasons: the shell is one build
            fetched from the server (ADR 0002), and the plugins are fifteen bundles of lazily loaded
            chunks (ADR 0102). A window that opens with every plugin broken and one that does not open
            at all are different reports, and until this block existed the panel could only speak to
            the first.
        -->
        <div class="flex flex-col gap-4" data-testid="offline-code">
            <div class="flex flex-col gap-1.5" data-testid="offline-shell">
                <div class="flex items-baseline justify-between gap-3 text-sm">
                    <span class="font-medium">This window's code</span>
                    <span class="text-xs text-muted-foreground" data-testid="offline-shell-source">
                        <template v-if="shellSource">{{ shellSource }}</template>
                        <template v-else>not said</template>
                    </span>
                </div>
                <p
                    class="text-xs"
                    :class="shell?.refused ? 'text-destructive' : 'text-muted-foreground'"
                    data-testid="offline-shell-note"
                >
                    {{ shellNote }}
                </p>
            </div>

            <div v-if="pluginCopy" class="flex flex-col gap-1.5" data-testid="offline-plugins">
                <div class="flex items-baseline justify-between gap-3 text-sm">
                    <span class="font-medium">Plugin code</span>
                    <span class="text-xs text-muted-foreground tabular-nums" data-testid="offline-plugins-count">
                        <template v-if="pluginCopy.state === 'unknown'">checking…</template>
                        <template v-else-if="pluginCopy.state === 'complete'">
                            all {{ pluginCopy.total }} files
                        </template>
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
                <!-- What the pass is doing right now, and what it worked out. Both are absent in an
                     app older than the fields, and neither is drawn then. -->
                <p v-if="pluginActivity" class="text-xs text-muted-foreground" data-testid="offline-plugins-activity">
                    {{ pluginActivity }}
                </p>
                <p
                    v-else-if="pluginChecked"
                    class="text-xs text-muted-foreground"
                    data-testid="offline-plugins-checked"
                >
                    {{ pluginChecked }}
                </p>

                <!-- Which plugin, not how many files. A row per bundle that is missing something,
                     always; the rest behind a toggle, because fifteen complete rows is a list nobody
                     is reading. -->
                <div v-if="pluginBundles.length > 0" class="flex flex-col gap-1">
                    <button
                        type="button"
                        class="flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                        data-testid="offline-plugins-toggle"
                        @click="showAllBundles = !showAllBundles"
                    >
                        <component :is="showAllBundles ? ChevronDown : ChevronRight" class="size-3" />
                        {{
                            showAllBundles
                                ? "Hide the plugins"
                                : `${pluginBundles.length} ${pluginBundles.length === 1 ? "plugin" : "plugins"}`
                        }}
                    </button>
                    <div
                        v-for="bundle in listedBundles"
                        :key="bundle.id"
                        class="flex items-baseline justify-between gap-3 text-xs"
                        :data-complete="bundle.held === bundle.files || undefined"
                        data-testid="offline-plugin-row"
                    >
                        <span class="truncate" :class="bundle.held < bundle.files && 'text-foreground'">
                            {{ bundle.name }}
                        </span>
                        <span class="shrink-0 tabular-nums text-muted-foreground">
                            <template v-if="bundle.held === bundle.files">{{ bundle.files }} files</template>
                            <template v-else>{{ bundle.held }} of {{ bundle.files }}</template>
                            <template v-if="!bundle.declared"> · files not listed</template>
                        </span>
                    </div>
                </div>
            </div>
        </div>

        <p v-if="failure" class="select-text text-sm text-destructive">{{ failure }}</p>

        <!--
            The outbox (ADR 0042). Shown here rather than hidden behind a badge because the promise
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
                    <!-- The label the queue has held all along: "New document", "Rename", "Message".
                         The panel used to read a field the main process has never sent, so every row
                         began with nothing. -->
                    <p class="truncate text-sm">{{ item.label }} · written {{ when(item.queuedAt) }}</p>
                    <p v-if="item.failure" class="select-text truncate text-xs text-destructive">
                        {{ item.failure }}
                    </p>
                    <p v-else class="text-xs text-muted-foreground">
                        <template v-if="item.state === 'sending'">Sending now</template>
                        <template v-else-if="item.attempts === 0">Waiting for a connection</template>
                        <template v-else>Waiting — tried {{ item.attempts }}×</template>
                        <!-- The call it will make. A queue of requests says what it will do by naming
                             them, and this is the line somebody reads when the label is not enough. -->
                        · <span class="select-text font-mono">{{ item.method }} {{ item.path }}</span>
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
        <div v-if="canSurvive" class="flex flex-col gap-2 border-t pt-4">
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

<style scoped></style>
