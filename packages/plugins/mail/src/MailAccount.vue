<script setup lang="ts">
import { Button } from "@note/ui/button";
import MailList from "./MailList.vue";
import { draftConfig } from "./draft";
import { railEntries, type RailEntry } from "./folders";
import { startMailDrag } from "./drag";
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";

/**
 * A mail account, as the thing you open to do mail: the folders on the left, the list beside them, and
 * the conversation beside that (§7.6).
 *
 * The account used to be `structural` — a row in the tree that expands and cannot be opened — on the
 * grounds that its whole content is the folders under it. That is true of the *tree* and false of the
 * product: a mailbox is a place you go, and going there meant picking a folder out of the sidebar and
 * opening it on its own, with no way back to the rest of the account and nowhere at all to write a new
 * mail from. This is the same move the RocketChat server made (§7.7), for the same reason.
 *
 * **The third column is the list's own.** `MailList` has drawn a folder beside the conversation being
 * read since it was written, and it draws it here unchanged — this view adds the rail and hands it a
 * folder. So there is one implementation of a mail list in this plugin, and opening a folder from the
 * sidebar still works exactly as it did, because it is the same component being handed nothing.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const folders = shallowRef<Container[]>([]);
const loading = ref(true);
const failure = ref("");
const composing = ref(false);

/** Which folder the rail has selected, kept in the view so a split pane does not send you back to Inbox. */
const selected = props.ctx.view.ref<string | undefined>("folder", undefined);
const railWidth = props.ctx.view.ref("railWidth", 208);

const paneEl = ref<HTMLElement>();
const paneWidth = ref(0);

/**
 * Below this the pane holds the rail and nothing else, and a folder opens in a tab of its own — the
 * same rule `MailList` applies one level down, and the reason a narrow account pane is a usable folder
 * picker rather than three columns of forty pixels each.
 */
const SPLIT_AT = 620;
const MIN_RAIL = 168;
const MIN_LIST = 360;
const STEP = 16;

const entries = computed(() => railEntries(folders.value));
const canSplit = computed(() => paneWidth.value >= SPLIT_AT);
const showing = computed(() => (canSplit.value ? selected.value : undefined));
const canEdit = computed(() => props.ctx.permission.value !== "view");
const draftsFolder = computed(() => entries.value.find((entry) => entry.role === "drafts")?.container);

async function load(): Promise<void> {
    failure.value = "";
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 200 });
        folders.value = page.items.filter((item) => item.type === "mail-folder");
        // Somewhere to be on arrival. The inbox if the server says which one it is, and otherwise the
        // first folder there is — an account open on nothing is a client asking you to guess.
        const first = entries.value.find((entry) => entry.role === "inbox") ?? entries.value[0];
        if (!selected.value || !folders.value.some((folder) => folder.id === selected.value)) {
            selected.value = first?.container.id;
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        loading.value = false;
    }
}

function select(entry: RailEntry): void {
    if (canSplit.value) {
        selected.value = entry.container.id;
        return;
    }
    // Too narrow to hold a list beside the rail: the folder becomes a tab, which is what it was
    // before this view existed and is still a perfectly good place for it.
    props.ctx.ui.open(entry.container.id);
}

/**
 * A new mail: a draft in the drafts folder, opened in the reading pane.
 *
 * This is the one thing the mail plugin could not do at all until now. Every draft was a *reply* —
 * started from a message, filed in its conversation (ADR 0025) — so writing to somebody you were not
 * already talking to had no entry point anywhere in the product.
 *
 * The selection is written into the list's own view state before the folder is switched to. That is
 * deliberate and not a trick: `ctx.view` is scoped to this view, not to a component, so the ref
 * `MailList` will read on mount is the ref this line writes — which is how a container one component
 * creates becomes the thing the next one is showing, without either of them holding the other.
 */
async function compose(): Promise<void> {
    const folder = draftsFolder.value;
    if (composing.value || !canEdit.value || !folder) {
        return;
    }
    composing.value = true;
    try {
        const draft = await props.ctx.containers.create({
            type: "mail-draft",
            parentId: folder.id,
            title: "New message",
            config: draftConfig({
                mode: "new",
                to: [],
                cc: [],
                subject: "",
                inReplyTo: "",
                references: [],
                answering: null,
                attachmentIds: []
            })
        });
        if (canSplit.value) {
            props.ctx.view.ref<string | undefined>(`${folder.id}:selected`, undefined).value = draft.id;
            selected.value = folder.id;
        } else {
            props.ctx.ui.open(draft.id);
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        composing.value = false;
    }
}

/**
 * The separator between the rail and the list. The same control the folder list has one level down and
 * the chat rail has in the other plugin, for the same reason: a column that is right on a laptop is a
 * third of a wide monitor. Pointer capture is what keeps the drag alive once the pointer leaves the
 * strip, which at any real speed is immediately.
 */
const dragging = ref(false);

function clampWidth(px: number): number {
    const room = paneWidth.value || px + MIN_LIST;
    return Math.max(MIN_RAIL, Math.min(px, room - MIN_LIST));
}

function startResize(event: PointerEvent): void {
    const handle = event.currentTarget as HTMLElement;
    const startX = event.clientX;
    const startWidth = railWidth.value;
    handle.setPointerCapture(event.pointerId);
    dragging.value = true;

    const move = (moved: PointerEvent): void => {
        railWidth.value = clampWidth(startWidth + (moved.clientX - startX));
    };
    const stop = (): void => {
        dragging.value = false;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", stop);
        handle.removeEventListener("pointercancel", stop);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    event.preventDefault();
}

/** The keyboard half of the same control: a separator nobody can reach with a key is not a control. */
function nudge(by: number): void {
    railWidth.value = clampWidth(railWidth.value + by);
}

onMounted(() => {
    void load();

    // A folder appearing, being renamed or being removed is a change on the account itself. What
    // happens *inside* a folder is the list's business, and reloading the rail for it would redraw
    // the whole view every time a mail arrives.
    const stop = props.ctx.containers.onChanged((event) => {
        if (event.parentId === props.ctx.containerId) {
            void load();
        }
    });
    props.ctx.onDispose(stop);

    // The pane's own width, not the window's: this view is as often half a screen as all of it.
    const observer = new ResizeObserver((entries) => {
        paneWidth.value = entries[0]?.contentRect.width ?? 0;
    });
    if (paneEl.value) {
        paneWidth.value = paneEl.value.getBoundingClientRect().width;
        observer.observe(paneEl.value);
    }
    props.ctx.onDispose(() => observer.disconnect());
});
</script>

<template>
    <div ref="paneEl" class="mail-account" :data-split="canSplit ? '' : undefined" data-slot="mail-account">
        <nav class="mail-rail" :style="canSplit ? { flex: `0 0 ${railWidth}px` } : undefined" aria-label="Folders">
            <header class="mail-rail-head">
                <!--
                    The one control this view adds that is not navigation. It is first, and it is the
                    only filled button on screen, because writing a mail is the thing you came to do
                    that the tree cannot do for you.
                -->
                <Button
                    v-if="canEdit"
                    class="mail-write"
                    size="sm"
                    type="button"
                    :disabled="composing || !draftsFolder"
                    data-tip="Write a new mail"
                    @click="compose"
                >
                    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                        <path
                            d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                    Write
                </Button>
            </header>

            <p v-if="failure" class="mail-note mail-note-bad">{{ failure }}</p>
            <p v-else-if="loading" class="mail-note">Loading…</p>
            <p v-else-if="entries.length === 0" class="mail-note">
                No folders yet. The server is checked every minute; a folder appears here as soon as one is mirrored.
            </p>

            <ul v-else class="mail-rail-items">
                <li v-for="entry in entries" :key="entry.container.id">
                    <!--
                        A folder is a container: it is dragged into a document like anything else, and
                        it opens as a tab of its own from the tree. Here it selects, which is what a
                        rail is for.
                    -->
                    <button
                        class="mail-rail-item"
                        type="button"
                        draggable="true"
                        :data-selected="entry.container.id === showing || undefined"
                        :aria-current="entry.container.id === showing ? 'true' : undefined"
                        @click="select(entry)"
                        @dragstart="startMailDrag($event, entry.container.id, entry.label)"
                    >
                        <svg class="mail-rail-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                            <path
                                v-for="(d, index) in entry.icon"
                                :key="index"
                                :d="d"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                            />
                        </svg>
                        <span class="mail-rail-label">{{ entry.label }}</span>
                    </button>
                </li>
            </ul>
        </nav>

        <div
            v-if="canSplit"
            class="mail-splitter"
            :data-dragging="dragging || undefined"
            role="separator"
            aria-orientation="vertical"
            :aria-valuenow="Math.round(railWidth)"
            aria-label="Resize the folder list"
            tabindex="0"
            @pointerdown="startResize"
            @keydown.left.prevent="nudge(-STEP)"
            @keydown.right.prevent="nudge(STEP)"
        ></div>

        <!--
            Keyed by the folder, so switching folders is a fresh list rather than one that has to be
            told to forget what it was showing. What it must *not* forget lives in `ctx.view` and is
            keyed by folder id there, so coming back to the inbox comes back to the mail you were
            reading in it.
        -->
        <MailList v-if="showing" :key="showing" :ctx="ctx" :folder-id="showing" class="mail-account-list" />
        <p v-else-if="canSplit && !loading" class="mail-empty">Pick a folder on the left.</p>
    </div>
</template>
