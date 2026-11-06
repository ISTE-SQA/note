<script setup lang="ts">
import MailList from "./MailList.vue";
import { ScrollArea } from "@note/ui/scroll-area";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@note/ui/dropdown-menu";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger
} from "@note/ui/context-menu";
import { emptiable, emptyFolder, fromMenu } from "../lib/moves";
import { draftConfig } from "../lib/draft";
import { railEntries, type RailEntry } from "../lib/folders";
import { queueMessage, registerNavigator, showInThread, type MailTarget } from "../lib/navigators";
import { startMailDrag } from "../lib/drag";
import { everyChild, traceOpen } from "@note/plugin-api";
import type { ContainerContext, SearchScope } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";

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

const paneEl = ref<HTMLElement>();
const paneWidth = ref(0);

/**
 * Below this there is no rail: the folder's list takes the whole pane, and the folders are a menu at
 * the head of it (the dropdown in the template) — the way a phone does mail.
 *
 * It used to be the other way round. A narrow pane held the rail and nothing else, and picking a
 * folder opened it in a tab of its own, so the account opened on a phone was a column of icons beside
 * an empty screen, and reading one mail took three tabs. The folder you are in is what a mail client
 * is for, and a strip of fourteen icons is the part that can fold away.
 */
const SPLIT_AT = 420;

/**
 * The rail, without the folders the mirror marked hidden (ADR 0155) — unticked in the account's
 * settings, or empty on the server. `folders` keeps all of them, so a search hit in a hidden folder
 * still opens where it lives.
 */
const entries = computed(() =>
    railEntries(folders.value.filter((folder) => (folder.config as { hidden?: unknown } | null)?.hidden !== true))
);
const canSplit = computed(() => paneWidth.value >= SPLIT_AT);
const showing = computed(() => selected.value);
const showingEntry = computed(() => entries.value.find((entry) => entry.container.id === showing.value));
const canEdit = computed(() => props.ctx.permission.value !== "view");
const draftsFolder = computed(() => entries.value.find((entry) => entry.role === "drafts")?.container);

/**
 * The first listing, as something to wait for.
 *
 * A capture reveals a hit the moment the tab is up (ADR 0028), which is while this view is still
 * asking the server what folders it has. Without this the rail is empty, `reveal` finds nothing to
 * select and answers "I cannot show that" — and the mail opens in a tab of its own beside the client
 * that was opened to hold it, which is the failure this whole phase exists to remove.
 */
let listed: Promise<void> | undefined;

async function load(): Promise<void> {
    failure.value = "";
    try {
        const children = await everyChild(props.ctx.containers, props.ctx.containerId);
        folders.value = children.filter((item) => item.type === "mail-folder");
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
    selected.value = entry.container.id;
}

/**
 * The folder a right-click landed on, for the rail's one menu — found from the tile, so the rail needs
 * no menu per folder. Anywhere else on the rail (the write tile, the gap under the last folder) is
 * `preventDefault`ed, which keeps reka's trigger from opening an empty menu.
 */
const menuEntry = shallowRef<RailEntry>();

function pickMenuEntry(event: MouseEvent): void {
    const id = (event.target as Element | null)?.closest?.("[data-folder-id]")?.getAttribute("data-folder-id");
    menuEntry.value = id ? entries.value.find((entry) => entry.container.id === id) : undefined;
    if (!menuEntry.value) {
        event.preventDefault();
    }
}

/** "Check for new mail now" — the list's refresh button, asked of the folder's account. */
function checkFolder(entry: RailEntry): Promise<void> {
    return fromMenu(props.ctx, "Checking for new mail", async () => {
        await props.ctx.rpc({ containerId: entry.container.id, action: "refresh" });
        props.ctx.ui.toast("Checked for new mail", { kind: "success" });
    });
}

function emptyFromMenu(entry: RailEntry): Promise<void> {
    return fromMenu(props.ctx, `Emptying ${entry.label}`, async () => {
        if (await emptyFolder(props.ctx, entry.container.id, entry.role)) {
            props.ctx.ui.toast(`Emptied ${entry.label}`, { kind: "success" });
        }
    });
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
                attachmentIds: [],
                quoteOnSend: false,
                queuedAt: null,
                sending: null
            })
        });
        props.ctx.view.ref<string | undefined>(`${folder.id}:selected`, undefined).value = draft.id;
        selected.value = folder.id;
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        composing.value = false;
    }
}

/**
 * Showing a mail somebody found somewhere else (ADR 0028).
 *
 * The manifest declares `openCapture` on this type, so a hit anywhere beneath an account opens the
 * **client** and is then handed here. Which folder, which row and which mail inside it all come out
 * of the hit's own ancestry (`targetOf`), so nothing is fetched to answer this.
 *
 * The selection is written into the list's own view state *before* the folder is switched to, which
 * is the same move `compose` makes and is not a trick: `ctx.view` is scoped to this view rather than
 * to a component, so the refs `MailList` reads on mount are the refs these lines write. The list is
 * keyed by the folder, so switching to one is a fresh list — and a fresh list that already knows what
 * it is meant to be showing.
 */
async function reveal(target: MailTarget): Promise<boolean> {
    traceOpen("mail: reveal");
    await listed;
    traceOpen("mail: folders listed");
    if (!folders.value.some((folder) => folder.id === target.folderId)) {
        /**
         * Listed again before giving up, because of mirror-on-demand (ADR 0062).
         *
         * Clicking a hit from the mail server fetches that mail and files it — into a folder this
         * account may never have opened, which the service therefore has to create. The rail is
         * refreshed by the change event that follows, and that has not arrived yet: this call is one
         * `await` behind the write. Without this the first mail from an unmirrored mailbox always
         * opened in a tab of its own, and the second one worked.
         */
        await load();
        traceOpen("mail: folders listed again");
    }
    if (!folders.value.some((folder) => folder.id === target.folderId)) {
        traceOpen("mail: folder not on the rail", undefined, "failed");
        // A folder nested inside another one is not on the rail, and neither is one this account has
        // not mirrored. Selecting its parent would be showing a different folder's mail and calling
        // it the answer.
        return false;
    }
    if (target.rowId) {
        props.ctx.view.ref<string | undefined>(`${target.folderId}:selected`, undefined).value = target.rowId;
        // The reader's header, for the moment before the list has a row of its own to read it from —
        // and for a conversation that is not a row of this folder at all.
        props.ctx.view.ref(`${target.folderId}:selectedSubject`, "").value = target.subject;
        // Taken by the list once its rows are up, which is what scrolls to it. One-shot: see `MailList`.
        props.ctx.view.ref<string | undefined>(`${target.folderId}:reveal`, undefined).value = target.rowId;
    }
    selected.value = target.folderId;
    if (target.rowId && target.messageId && !showInThread(target.rowId, target.messageId)) {
        // The conversation is drawn by the platform in a shadow root of its own, three asynchronous
        // steps from here — unless it was already the one open, which is the line above. It picks
        // this up as it loads.
        queueMessage(target.rowId, target.messageId);
    }
    return true;
}

/**
 * The mail on screen, then its folder, then the account (ADR 0059).
 *
 * The order is the reader's own: what is open in the reading pane is what "search here as well" means,
 * and the account — four thousand mails deep — is what everything else means. Both the folder and the
 * account are asked upstream, because an IMAP `SEARCH` in one mailbox is one round trip that returns a
 * whole page where the account's walks every mailbox it has (`service/main.ts`), so the open folder is
 * the deeper answer as well as the nearer one; the same mail coming back from both is one row, because
 * an upstream hit's id is its mailbox and uid and the panel keeps the nearer of two.
 *
 * The row is claimed — this plugin finds the words inside the mail it has drawn, which the index
 * cannot: there is one row per container in it, so the most it can say about a mail is that it matched.
 */
function scopes(): SearchScope[] {
    const account: SearchScope = {
        containerId: props.ctx.containerId,
        label: props.ctx.container.value.title,
        upstream: true
    };
    const folder = showing.value ? folders.value.find((entry) => entry.id === showing.value) : undefined;
    if (!folder) {
        return [account];
    }
    const open = props.ctx.view.ref<string | undefined>(`${folder.id}:selected`, undefined).value;
    const subject = props.ctx.view.ref(`${folder.id}:selectedSubject`, "").value;
    const rest: SearchScope[] = [{ containerId: folder.id, label: folder.title, upstream: true }, account];
    return open ? [{ containerId: open, label: subject || "This conversation", answeredHere: true }, ...rest] : rest;
}

onMounted(() => {
    listed = load();
    props.ctx.onDispose(registerNavigator(props.ctx, { reveal, scopes }));

    // A folder appearing, being renamed or being removed is a change on the account itself. What
    // happens *inside* a folder is the list's business, and reloading the rail for it would redraw
    // the whole view every time a mail arrives.
    const stop = props.ctx.containers.onChanged((event) => {
        // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
        if (event.change === "content") {
            return;
        }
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

/**
 * One tile on the folder rail.
 *
 * "You are here" is worn as a **tint** rather than a fill: at this size a filled tile reads as a
 * button asking to be pressed, and what this one has to say is where you are.
 */
const RAIL_TILE =
    "flex flex-none cursor-pointer items-center justify-center rounded-[calc(var(--radius)+2px)] " +
    "border-0 bg-none font-[inherit] text-[0.875rem] font-medium " +
    "text-[color-mix(in_oklab,var(--foreground)_70%,transparent)] transition-colors duration-120 " +
    "[inline-size:2.25rem] [block-size:2.25rem] not-disabled:hover:bg-accent " +
    "not-disabled:hover:text-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 " +
    "focus-visible:outline-ring disabled:cursor-default disabled:opacity-50 " +
    "data-[selected]:bg-[var(--brand-tint,color-mix(in_oklch,var(--brand,currentColor)_18%,transparent))] " +
    "data-[selected]:text-[var(--brand,currentColor)]";

/**
 * Writing a mail, for a pane with no rail: a round button in the bottom right corner, where a phone's
 * mail client keeps it, rather than an item in the folder menu that nobody opens to write.
 *
 * Reserved (`ui.reserve`), because the shell floats the agent's button in that same corner of a
 * desktop pane — a narrow one is still a desktop pane — and the two would sit on top of each other.
 * The phone's shell has no corner button, and the reservation then costs nothing. Hidden while a
 * conversation covers the list (`data-stacked` on `MailList`): that is reading, and the button would
 * sit over the mail.
 */
const fab = ref<HTMLElement>();
let releaseFab: (() => void) | undefined;
watch(fab, (element) => {
    releaseFab?.();
    releaseFab = element ? props.ctx.ui.reserve(element) : undefined;
});
onBeforeUnmount(() => releaseFab?.());

/** The one filled control on the rail: writing a mail is an action, not a place. */
const WRITE_TILE =
    "bg-[var(--brand,var(--primary))] text-[var(--brand-foreground,var(--primary-foreground))] " +
    "not-disabled:hover:bg-[color-mix(in_oklab,var(--brand,var(--primary))_88%,black)] " +
    "not-disabled:hover:text-[var(--brand-foreground,var(--primary-foreground))]";
</script>

<template>
    <div
        ref="paneEl"
        class="mail-account relative flex h-full min-h-0 text-[0.875rem] text-foreground"
        :data-split="canSplit ? '' : undefined"
        data-slot="mail-account"
    >
        <!--
            An icon rail, the shape the shell's own is (§6.1): a strip of tiles, a tooltip each, the
            one you are in wearing the brand tint. Names are what the tooltip is for — a column wide
            enough for "Gesendete Objekte" is a column of mostly nothing, and the folders anybody
            visits are the three at the top, which have glyphs. The rest carry their initial, which is
            what the shell does for a workspace with no icon and for the same reason: a rail of
            identical folder glyphs distinguishes nothing.
        -->
        <!-- The rail is narrow and a permanent bar took a third of a tile's width off it and never
             went away, which is the clearest case in this plugin for an overlay that fades. -->
        <ScrollArea v-if="canSplit" class="flex-none border-r border-border [inline-size:3.5rem]">
            <nav class="flex flex-col items-center gap-1 py-1.5 select-none" aria-label="Folders">
                <!--
                The one control here that is not navigation, and first because writing a mail is what
                you came to do that the tree cannot do for you. It wears the brand outright rather than
                as a tint: the tiles below say "you are here", and this one says "press me".
            -->
                <button
                    v-if="canEdit"
                    :class="[RAIL_TILE, WRITE_TILE]"
                    type="button"
                    :disabled="composing || !draftsFolder"
                    aria-label="Write a new mail"
                    data-tip="Write a new mail"
                    data-tip-side="right"
                    @click="compose"
                >
                    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                        <path
                            d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </button>
                <div
                    v-if="canEdit"
                    class="my-1 flex-none bg-border [block-size:1px] [inline-size:1.75rem]"
                    aria-hidden="true"
                ></div>

                <p v-if="failure" class="px-[0.1rem] py-2 text-destructive">{{ failure }}</p>
                <p v-else-if="loading" class="px-[0.1rem] py-2 text-muted-foreground" aria-label="Loading">…</p>
                <p
                    v-else-if="entries.length === 0"
                    class="px-[0.1rem] py-2 text-muted-foreground"
                    data-tip="No folders yet. The server is checked every minute; a folder appears as soon as one is mirrored."
                    data-tip-side="right"
                >
                    —
                </p>

                <ContextMenu v-else>
                    <ContextMenuTrigger as-child>
                        <ul
                            class="m-0 flex w-full list-none flex-col items-center gap-1 p-0"
                            @contextmenu="pickMenuEntry"
                        >
                            <li v-for="entry in entries" :key="entry.container.id">
                                <!--
                        A folder is a container: it is dragged into a document like anything else, and
                        it opens as a tab of its own from the tree. Here it selects, which is what a
                        rail is for.
                    -->
                                <button
                                    :class="RAIL_TILE"
                                    type="button"
                                    draggable="true"
                                    :data-folder-id="entry.container.id"
                                    :data-selected="entry.container.id === showing || undefined"
                                    :aria-current="entry.container.id === showing ? 'true' : undefined"
                                    :aria-label="entry.label"
                                    :data-tip="entry.label"
                                    data-tip-side="right"
                                    @click="select(entry)"
                                    @dragstart="startMailDrag($event, entry.container.id, entry.label)"
                                >
                                    <svg
                                        v-if="entry.icon"
                                        viewBox="0 0 24 24"
                                        width="18"
                                        height="18"
                                        aria-hidden="true"
                                    >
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
                                    <span v-else class="leading-none" aria-hidden="true">{{ entry.initial }}</span>
                                </button>
                            </li>
                        </ul>
                    </ContextMenuTrigger>
                    <ContextMenuContent v-if="menuEntry" class="w-56" data-testid="mail-folder-menu">
                        <ContextMenuItem @select="select(menuEntry)">
                            <component :is="ctx.ui.icon('folder-open')" class="size-4 text-muted-foreground" />
                            Open
                        </ContextMenuItem>
                        <ContextMenuItem
                            @select="ctx.ui.open(menuEntry.container.id, { exact: true, permanent: true })"
                        >
                            <component :is="ctx.ui.icon('external-link')" class="size-4 text-muted-foreground" />
                            Open in a tab
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem @select="checkFolder(menuEntry)">
                            <component :is="ctx.ui.icon('refresh-cw')" class="size-4 text-muted-foreground" />
                            Check for new mail
                        </ContextMenuItem>
                        <ContextMenuItem
                            v-if="emptiable(menuEntry.role)"
                            :disabled="!canEdit"
                            variant="destructive"
                            @select="emptyFromMenu(menuEntry)"
                        >
                            <component :is="ctx.ui.icon('trash-2')" class="size-4" />
                            Empty {{ menuEntry.label }}
                        </ContextMenuItem>
                    </ContextMenuContent>
                </ContextMenu>
            </nav>
        </ScrollArea>

        <!--
            Keyed by the folder, so switching folders is a fresh list rather than one that has to be
            told to forget what it was showing. What it must *not* forget lives in `ctx.view` and is
            keyed by folder id there, so coming back to the inbox comes back to the mail you were
            reading in it.
        -->
        <MailList v-if="showing" :key="showing" :ctx="ctx" :folder-id="showing" class="min-w-0 flex-1">
            <!--
                The rail, folded into the head of the list for a pane with no room for it: which folder
                this is, as the button that changes it, and writing a mail beside it — the one action
                the rail put first, still first.
            -->
            <template v-if="!canSplit" #lead>
                <DropdownMenu>
                    <DropdownMenuTrigger as-child>
                        <button
                            type="button"
                            class="flex h-8 max-w-40 min-w-0 flex-none cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                            :aria-label="`Folder: ${showingEntry?.label ?? 'none'}. Change folder`"
                            data-testid="mail-folder-switch"
                        >
                            <svg
                                v-if="showingEntry?.icon"
                                class="flex-none"
                                viewBox="0 0 24 24"
                                width="16"
                                height="16"
                                aria-hidden="true"
                            >
                                <path
                                    v-for="(d, index) in showingEntry.icon"
                                    :key="index"
                                    :d="d"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                />
                            </svg>
                            <span class="truncate">{{ showingEntry?.label ?? "Folders" }}</span>
                            <svg
                                class="flex-none opacity-60"
                                viewBox="0 0 24 24"
                                width="14"
                                height="14"
                                aria-hidden="true"
                            >
                                <path
                                    d="m6 9 6 6 6-6"
                                    fill="none"
                                    stroke="currentColor"
                                    stroke-width="2"
                                    stroke-linecap="round"
                                    stroke-linejoin="round"
                                />
                            </svg>
                        </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" class="w-60" data-testid="mail-folder-list">
                        <DropdownMenuItem
                            v-for="entry in entries"
                            :key="entry.container.id"
                            :data-folder-id="entry.container.id"
                            :data-selected="entry.container.id === showing || undefined"
                            :class="entry.container.id === showing && 'font-semibold'"
                            @select="select(entry)"
                        >
                            <svg
                                v-if="entry.icon"
                                class="size-4 flex-none text-muted-foreground"
                                viewBox="0 0 24 24"
                                aria-hidden="true"
                            >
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
                            <span
                                v-else
                                class="flex size-4 flex-none items-center justify-center text-xs text-muted-foreground"
                                aria-hidden="true"
                                >{{ entry.initial }}</span
                            >
                            <span class="truncate">{{ entry.label }}</span>
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </template>
        </MailList>
        <p v-else-if="!loading" class="flex flex-1 items-center justify-center p-8 text-muted-foreground select-none">
            {{
                canSplit
                    ? "Pick a folder on the left."
                    : failure || "No folders yet. The server is checked every minute."
            }}
        </p>
        <button
            v-if="!canSplit && canEdit"
            ref="fab"
            type="button"
            :class="[
                WRITE_TILE,
                'absolute right-4 bottom-4 z-20 flex size-14 cursor-pointer items-center justify-center rounded-2xl border-0 shadow-lg transition-colors',
                'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50',
                '[.mail-account:has([data-stacked])_&]:hidden'
            ]"
            :disabled="composing || !draftsFolder"
            aria-label="Write a new mail"
            data-tip="Write a new mail"
            data-tip-side="left"
            data-testid="mail-write-fab"
            @click="compose"
        >
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                <path
                    d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                />
            </svg>
        </button>
    </div>
</template>
