<script setup lang="ts">
import { avatarColours, initialsOf } from "./avatar";
import { readMessage, senderLabel, whenLabel, type MessageInfo } from "./config";
import { previewOf } from "./preview";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { CONTENT } from "@note/editor-document";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * A folder, as the searchable list §7.6 asks for: one row per thread, newest activity first.
 *
 * A thread's row is drawn from its **children's** `config` — sender, date, preview, whether anything
 * is unread — which is why the mirror writes those (`mirror.ts`). Reading the bodies to draw a list
 * would mean opening every mail in the folder to show you that they exist.
 *
 * The one exception is a message mirrored before previews existed, whose `config.preview` is empty.
 * Those bodies *are* read, once, for the rows actually on screen and no more (see {@link backfill}) —
 * a list where half the rows have no content line looks broken in a way that is worth one bounded
 * fetch to avoid.
 */
const props = defineProps<{ ctx: ContainerContext }>();

interface Row {
    thread: Container;
    subject: string;
    from: string;
    info: MessageInfo | undefined;
    preview: string;
    when: string;
    /** The full date, for the title attribute: the row shows "Tue 09:14" and this says which Tuesday. */
    fullWhen: string;
    at: number;
    unread: boolean;
    count: number;
    /** The message the preview would come from, if it has to be read. */
    lastMessageId: string | undefined;
}

const rows = shallowRef<Row[]>([]);
const loading = ref(true);
const failure = ref("");
const filter = ref("");
const refreshing = ref(false);
const checkedAt = ref<number>();

/** How many missing previews are worth reading bodies for. Beyond this the rows stay bare. */
const BACKFILL_LIMIT = 40;

const shown = computed(() => {
    const needle = filter.value.trim().toLowerCase();
    if (!needle) {
        return rows.value;
    }
    return rows.value.filter(
        (row) =>
            row.subject.toLowerCase().includes(needle) ||
            row.from.toLowerCase().includes(needle) ||
            row.preview.toLowerCase().includes(needle)
    );
});

/** One thread's row, from its messages. A thread with none is still listed — it is still a thread. */
async function describe(thread: Container): Promise<Row> {
    const page = await props.ctx.containers.children(thread.id, { limit: 200 });
    const messages = page.items.map(readMessage);
    const last = messages.at(-1);
    const lastContainer = page.items.at(-1);
    return {
        thread,
        subject: thread.title,
        from: last ? senderLabel(last) : "",
        info: last,
        preview: last?.preview ?? "",
        when: last ? whenLabel(last.date) : "",
        fullWhen: last?.date ? new Date(last.date).toLocaleString() : "",
        at: last ? Date.parse(last.date) || 0 : 0,
        unread: messages.some((message) => !message.seen),
        count: messages.length,
        lastMessageId: lastContainer?.id
    };
}

async function load(): Promise<void> {
    loading.value = true;
    failure.value = "";
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 200 });
        const described = await Promise.all(page.items.map((thread) => describe(thread)));
        // Newest conversation first, which is what every mail client does and what the tree cannot
        // do: the sidebar orders by sort key, and a thread's position there is where it was created.
        rows.value = described.sort((left, right) => right.at - left.at);
        void backfill();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * Previews for rows the mirror never wrote one for.
 *
 * Sequential rather than parallel, and capped: this opens a CRDT document per message, and forty of
 * those at once on a folder somebody has just scrolled to is the melting-the-server pattern the mirror
 * is careful to avoid. It also runs *after* the list has painted, so the rows appear immediately and
 * the content lines fill in behind them.
 *
 * Nothing is written back. Storing the result would be the browser writing a field the service owns,
 * racing the next mirror pass for it; the cost of recomputing is one document read per legacy message
 * per visit, and legacy messages are a set that only shrinks.
 */
async function backfill(): Promise<void> {
    const pending = rows.value.filter((row) => row.preview === "" && row.lastMessageId).slice(0, BACKFILL_LIMIT);
    for (const row of pending) {
        try {
            const handle = await props.ctx.document(row.lastMessageId!);
            await handle.ready;
            const preview = previewOf(handle.doc.getText(CONTENT).toString());
            if (preview) {
                // Replaced rather than mutated: `rows` is a `shallowRef`, so the row objects are not
                // reactive and only the array identity changing redraws the list.
                rows.value = rows.value.map((current) =>
                    current.thread.id === row.thread.id ? { ...current, preview } : current
                );
            }
        } catch {
            // A body that cannot be read is a row without a content line, which is what it was
            // already. Not worth a message to the user, and certainly not worth stopping the rest.
        }
    }
}

/**
 * "Check now": the platform forwards it to this plugin's service, which reads the account (ADR 0010).
 *
 * The service is **already** checking every account on a timer of its own (`MAIL_POLL_MS`, a minute by
 * default), whether or not anybody has this folder open, and it will go on doing so with every browser
 * closed — that is what makes it a mirror rather than a client, and it is what a push notification
 * will hang off when there is one. So this button is not how mail arrives; it is how you stop waiting
 * up to a minute for it. Hence an icon rather than a call to action, and hence the "checked HH:MM"
 * beside it: the honest thing to show is when the mirror last ran, not an invitation to run it.
 */
async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: props.ctx.containerId, action: "refresh" });
        await load();
        checkedAt.value = Date.now();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

function openThread(row: Row): void {
    props.ctx.ui.open(row.thread.id);
}

const checkedLabel = computed(() =>
    checkedAt.value
        ? new Date(checkedAt.value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
        : ""
);

onMounted(() => {
    void load();
    // The service creates containers as it mirrors; the list follows without a reload.
    const stop = props.ctx.containers.onChanged((event) => {
        if (event.parentId === props.ctx.containerId) {
            void load();
        }
    });
    props.ctx.onDispose(stop);
});
</script>

<template>
    <div class="mail-list" data-slot="mail-list">
        <header class="mail-list-head">
            <input
                v-model="filter"
                class="mail-filter"
                type="search"
                placeholder="Search this folder"
                aria-label="Search this folder"
            />
            <span v-if="checkedLabel" class="mail-checked">checked {{ checkedLabel }}</span>
            <button
                class="mail-icon-button"
                type="button"
                :disabled="refreshing"
                :data-busy="refreshing || undefined"
                aria-label="Check for new mail now"
                title="Check for new mail now — the server checks on its own every minute"
                @click="refresh"
            >
                <!-- Inline rather than an icon font: a plugin's asset budget is its own bundle. -->
                <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                    <path
                        d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                    />
                </svg>
            </button>
        </header>

        <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>
        <p v-else-if="loading" class="mail-note">Loading…</p>
        <p v-else-if="rows.length === 0" class="mail-note">
            Nothing mirrored here yet. The server checks every minute; the button checks now.
        </p>
        <p v-else-if="shown.length === 0" class="mail-note">No thread matches “{{ filter }}”.</p>

        <ul v-else class="mail-rows">
            <li v-for="row in shown" :key="row.thread.id">
                <button class="mail-row" type="button" :data-unread="row.unread || undefined" @click="openThread(row)">
                    <span
                        v-if="row.info"
                        class="mail-avatar"
                        aria-hidden="true"
                        :style="{
                            background: avatarColours(row.info).background,
                            color: avatarColours(row.info).foreground
                        }"
                        >{{ initialsOf(row.info) }}</span
                    >
                    <span v-else class="mail-avatar mail-avatar-empty" aria-hidden="true"></span>

                    <span class="mail-row-from">{{ row.from }}</span>
                    <span class="mail-row-subject">{{ row.subject }}</span>
                    <span class="mail-row-preview">{{ row.preview }}</span>

                    <!-- Always rendered, empty or not: a badge that appears only sometimes is a badge
                         that shoves the time sideways from row to row. -->
                    <span class="mail-row-count">{{ row.count > 1 ? row.count : "" }}</span>
                    <span class="mail-row-when" :title="row.fullWhen">{{ row.when }}</span>
                </button>
            </li>
        </ul>
    </div>
</template>
