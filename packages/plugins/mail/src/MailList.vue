<script setup lang="ts">
import { readMessage, senderLabel, whenLabel } from "./config";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * A folder, as the searchable list §7.6 asks for: one row per thread, newest activity first.
 *
 * A thread's row is drawn from its **children's** `config` — sender, date, whether anything is
 * unread — which is why the mirror writes those (`mirror.ts`). Reading the bodies to draw a list
 * would mean opening every mail in the folder to show you that they exist.
 *
 * Clicking a thread opens it through the shell. §7.6 wants a split when the pane is wide and a tab
 * when it is not; that is a decision about the layout, which the shell owns — a pane deciding where
 * its own successor goes is a pane reaching outside itself. Today `ui.open` gives a tab.
 */
const props = defineProps<{ ctx: ContainerContext }>();

interface Row {
    thread: Container;
    subject: string;
    from: string;
    when: string;
    at: number;
    unread: boolean;
    count: number;
}

const rows = shallowRef<Row[]>([]);
const loading = ref(true);
const failure = ref("");
const filter = ref("");
const refreshing = ref(false);

const shown = computed(() => {
    const needle = filter.value.trim().toLowerCase();
    if (!needle) {
        return rows.value;
    }
    return rows.value.filter(
        (row) => row.subject.toLowerCase().includes(needle) || row.from.toLowerCase().includes(needle)
    );
});

/** One thread's row, from its messages. A thread with none is still listed — it is still a thread. */
async function describe(thread: Container): Promise<Row> {
    const page = await props.ctx.containers.children(thread.id, { limit: 200 });
    const messages = page.items.map(readMessage);
    const last = messages.at(-1);
    return {
        thread,
        subject: thread.title,
        from: last ? senderLabel(last) : "",
        when: last ? whenLabel(last.date) : "",
        at: last ? Date.parse(last.date) || 0 : 0,
        unread: messages.some((message) => !message.seen),
        count: messages.length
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
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

/**
 * "Check now": the platform forwards it to this plugin's service, which reads the account (ADR 0010).
 * The list reloads afterwards rather than waiting for the tree to tell it — the mirror may have
 * created nothing, and a button that appears to do nothing is worse than one that says so.
 */
async function refresh(): Promise<void> {
    refreshing.value = true;
    try {
        await props.ctx.rpc({ containerId: props.ctx.containerId, action: "refresh" });
        await load();
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        refreshing.value = false;
    }
}

function openThread(row: Row): void {
    props.ctx.ui.open(row.thread.id);
}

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
            <button class="mail-button" type="button" :disabled="refreshing" @click="refresh">
                {{ refreshing ? "Checking…" : "Check now" }}
            </button>
        </header>

        <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>
        <p v-else-if="loading" class="mail-note">Loading…</p>
        <p v-else-if="rows.length === 0" class="mail-note">Nothing mirrored here yet. “Check now” asks the server.</p>
        <p v-else-if="shown.length === 0" class="mail-note">No thread matches “{{ filter }}”.</p>

        <ul v-else class="mail-rows">
            <li v-for="row in shown" :key="row.thread.id">
                <button class="mail-row" type="button" :data-unread="row.unread || undefined" @click="openThread(row)">
                    <span class="mail-row-from">{{ row.from }}</span>
                    <span class="mail-row-subject">{{ row.subject }}</span>
                    <span v-if="row.count > 1" class="mail-row-count">{{ row.count }}</span>
                    <span class="mail-row-when">{{ row.when }}</span>
                </button>
            </li>
        </ul>
    </div>
</template>
