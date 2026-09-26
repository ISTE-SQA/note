<script setup lang="ts">
import { openSearchHit } from "@/components/search/navigate";
import { collapseBlocks } from "@/components/search/rows";
import type { SearchHit } from "@note/protocol";
import SearchHitRow from "@/components/search/SearchHitRow.vue";
import PluginHitRow from "@/components/search/PluginHitRow.vue";
import { rowContextFor } from "@/components/search/rows";
import { fromIndex } from "@/state/container-search";
import { Command, CommandGroup, CommandItem, CommandList } from "@note/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { ScrollArea } from "@note/ui/scroll-area";
import { logger } from "@/lib/logger";
import { commands, type ShellCommand } from "@/state/commands";
import { createSearchController, ensureContainerTypes, paletteOpen, paletteSeed } from "@/state/search";
import { openStartPage } from "@/state/start";
import { answeringOffline } from "@/lib/api";
import { ArrowRight, CloudOff, CornerDownLeft, Loader2, Search, Terminal } from "@lucide/vue";
import { ListboxFilter } from "reka-ui";
import { computed, onBeforeUnmount, ref, watch } from "vue";

/**
 * The command palette (Note.md §6.3): the shell's primary way into the search index, and the first
 * place the command registry built in Milestone 2 has ever been visible.
 *
 * It is built on the shadcn `Command` primitives for the listbox semantics — roving highlight, Enter
 * on the highlighted option, the right ARIA roles — but not on `CommandInput`, because that component
 * filters the rendered items by substring. Our items are already the answer to the query: the server
 * matched them with `websearch_to_tsquery`, which stems, honours quoted phrases and understands `or`,
 * and a substring pass on top of that would hide a hit whose match is in the body rather than in the
 * title. Driving the underlying `ListboxFilter` ourselves leaves the client-side filter with an empty
 * search, which is exactly "show me everything I was given".
 */
const controller = createSearchController();
const { term, hits: found, status, hasMore, error } = controller;

/**
 * One row per place (`collapseBlocks`): a table made on a page and the page itself are one answer to
 * "where is that word", and two rows both named after the page would be the same answer twice.
 */
const hits = computed(() => collapseBlocks(found.value));

/** The listbox's value, which is also what decides the highlighted row — see {@link syncHighlight}. */
const highlighted = ref("");

interface CommandEntry {
    key: string;
    command: ShellCommand;
}

/**
 * Commands are matched here rather than on the server: they are a handful of entries that live only
 * in this tab, and the plugin that registered one is entitled to have it found by its own words.
 */
const matchingCommands = computed<CommandEntry[]>(() => {
    const needle = term.value.trim().toLowerCase();
    return commands.value
        .filter((command) => needle === "" || command.label.toLowerCase().includes(needle))
        .slice(0, 8)
        .map((command) => ({ key: `${command.ownerId}:${command.id}`, command }));
});

const showFullSearch = computed(() => term.value.trim().length > 0);

/** Every option in render order. Only used to decide what Enter acts on before the user has moved. */
const values = computed(() => [
    ...matchingCommands.value.map((entry) => `command:${entry.key}`),
    ...hits.value.map((hit) => `hit:${hit.containerId}`),
    ...(showFullSearch.value ? ["all"] : [])
]);

/**
 * Puts the highlight back on the first row every time the answer changes.
 *
 * The listbox highlights whatever its model names, so this is what makes Enter open the top result
 * rather than nothing. It used to be gentler — keep a highlight the user had moved, as long as the
 * option it pointed at survived — and that reasoning had a hole exactly the width of the last row.
 * `all` (“Search everything for …”) is in the list for **every** non-empty term, so once the highlight
 * landed there it never left. And it landed there immediately: the first keystroke narrows the command
 * list to nothing, `all` is briefly the only option, and the hits that arrive 200ms later all appear
 * *above* a highlight that had every right to stay where it was. Typing `test` and pressing Enter went
 * to the full search, past twenty results, every time.
 *
 * So the first row wins, and the cost is that arrowing down and then typing starts again from the top
 * — which is what starting a new search means. The key rather than the array because `values` is a
 * computed that rebuilds on every recompute: watching it directly would re-point the highlight at
 * moments when nothing about the list had actually changed.
 */
watch(
    () => values.value.join("\u0000"),
    () => {
        highlighted.value = values.value[0] ?? "";
    }
);

watch(paletteOpen, (open) => {
    if (open) {
        // Assigning the term is enough to start a search: the controller watches it. A seeded palette
        // therefore waits out the same debounce as a typed one, which is the point — whoever opened it
        // with a term probably has more of it to type.
        term.value = paletteSeed.value;
        void ensureContainerTypes();
    } else {
        controller.clear();
        term.value = "";
    }
});

/**
 * Ctrl/Cmd-K used to be bound here, with its own capture-phase listener. Milestone 5 moved it to
 * `lib/shell-bindings.ts`, on the shell's one keybinding layer — which matters because two capture
 * listeners on the same window both fire (`stopPropagation` does not stop a sibling), so a palette
 * that kept its own binding would have toggled twice per press and never opened at all.
 *
 * The guard that went with it — not while signed out, where the palette is still mounted over the
 * login view and Ctrl-K belongs to the browser — is now the binding's `when`.
 */
onBeforeUnmount(() => {
    controller.dispose();
});

async function runCommand(entry: CommandEntry): Promise<void> {
    paletteOpen.value = false;
    try {
        await entry.command.run();
    } catch (thrown) {
        // A plugin's command throwing must not take the shell with it, and the palette has already
        // closed by then — the log is the only honest place left to say so.
        logger.warn("command failed", entry.key, thrown);
    }
}

/**
 * `openSearchHit`, not `openContainer`: the hit carries a locator and an ancestry, and both are
 * wasted by an open that takes an id.
 *
 * A RocketChat message found here opens the RocketChat client with that room and that message
 * showing, rather than one mirrored message on its own with no room around it. The palette does not
 * decide that and does not know which types claim it — since ADR 0028 nothing on this path does, and
 * `openContainer` resolves the application for every door alike.
 */
async function openHit(hit: SearchHit): Promise<void> {
    paletteOpen.value = false;
    await openSearchHit(hit, { query: term.value });
}

/**
 * The way out of a one-line palette and into the filters, the paging and the snippets: the start page,
 * opened as a tab with this term already in its box. It used to be a route of its own, which meant
 * leaving the shell — and then coming back to it — to narrow a search by type.
 */
async function openFullSearch(): Promise<void> {
    const q = term.value.trim();
    paletteOpen.value = false;
    await openStartPage({ term: q });
}
</script>

<template>
    <Dialog v-model:open="paletteOpen">
        <!-- No close button: it would sit on top of the first row of the list, and a palette is closed
             with Escape by everyone who opens one with a shortcut. -->
        <!--
            **Anchored near the top, not centred.** A dialog is centred by default, so a palette that
            grows as its answers arrive grows in both directions at once: the box, the input and every
            row already on screen slide upwards while the reader is still typing into them. Pinning
            `top` and dropping the translate makes it grow downwards only, so the box has one fixed
            edge and the input never moves — which is what IntelliJ's Search Everywhere does, and the
            reason it can be typed into without looking.

            `--scroll-area-bound` is what makes the list scroll rather than being clipped: `max-h`
            alone leaves the height chain indefinite and reka's viewport takes its content's height.
            See `.scroll-area-bounded` in `@note/ui/base.css`. The length is this box's own — 70vh less
            its chrome, which is the 2.75rem filter row, the ~1.8rem footer and two borders.
        -->
        <DialogContent
            class="top-[12vh] flex max-h-[70vh] translate-y-0 flex-col gap-0 overflow-hidden p-0 [--scroll-area-bound:calc(70vh-4.75rem)] sm:max-w-2xl"
            data-slot="command-palette"
            :show-close-button="false"
        >
            <DialogHeader class="sr-only">
                <DialogTitle>Command palette</DialogTitle>
                <DialogDescription>Search every container, or run a command.</DialogDescription>
            </DialogHeader>

            <Command v-model="highlighted" class="flex min-h-0 flex-1 flex-col bg-transparent">
                <div class="flex h-11 shrink-0 items-center gap-2 border-b px-3">
                    <Search class="size-4 shrink-0 opacity-50" />
                    <ListboxFilter
                        v-model="term"
                        auto-focus
                        data-testid="search-palette-input"
                        placeholder="Search everything, or type a command"
                        aria-label="Search everything, or type a command"
                        class="h-10 w-full bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
                    />
                    <Loader2 v-if="status === 'loading'" class="size-4 shrink-0 animate-spin text-muted-foreground" />
                </div>

                <!-- The list scrolls in a ScrollArea rather than in `CommandList`'s own overflow, which
                     is switched off here: the house rule is one scrollbar implementation everywhere,
                     and the listbox scrolls its highlighted row into the nearest scrollable ancestor
                     either way.

                     `scroll-area-bounded` is not decoration: without it this scrolled nowhere at all,
                     because `flex-1` inside a `max-h` box is a used height and not a definite one. -->
                <ScrollArea class="scroll-area-bounded min-h-0 flex-1">
                    <CommandList class="max-h-none overflow-visible" data-testid="search-palette-list">
                        <CommandGroup v-if="matchingCommands.length > 0" heading="Commands">
                            <CommandItem
                                v-for="entry in matchingCommands"
                                :key="entry.key"
                                :value="`command:${entry.key}`"
                                data-testid="palette-command"
                                @select="runCommand(entry)"
                            >
                                <Terminal class="size-4 text-muted-foreground" />
                                <span class="truncate">{{ entry.command.label }}</span>
                                <span
                                    v-if="entry.command.keys?.length"
                                    class="ml-auto text-xs tracking-widest text-muted-foreground"
                                >
                                    {{ entry.command.keys.join(" ") }}
                                </span>
                            </CommandItem>
                        </CommandGroup>

                        <CommandGroup v-if="hits.length > 0" heading="Results">
                            <CommandItem
                                v-for="hit in hits"
                                :key="hit.containerId"
                                :value="`hit:${hit.containerId}`"
                                data-testid="search-hit"
                                class="items-start py-2"
                                @select="openHit(hit)"
                            >
                                <!--
                                    No `scope`: the palette searches everything and stands in nothing,
                                    so a row here says where a hit is in full (ADR 0059) — which is the
                                    same row that says almost nothing inside the container it names.
                                -->
                                <PluginHitRow
                                    v-if="rowContextFor(hit)"
                                    :hit="fromIndex(hit)"
                                    :ctx="rowContextFor(hit)!"
                                    :query="term"
                                />
                                <SearchHitRow v-else :hit="hit" show-snippet :query="term" />
                            </CommandItem>
                        </CommandGroup>

                        <CommandGroup v-if="showFullSearch">
                            <CommandItem value="all" data-testid="palette-full-search" @select="openFullSearch">
                                <ArrowRight class="size-4 text-muted-foreground" />
                                <span class="truncate">Search everything for “{{ term.trim() }}”</span>
                            </CommandItem>
                        </CommandGroup>

                        <p v-if="error" class="px-3 py-6 text-center text-sm text-destructive">{{ error }}</p>
                        <p
                            v-else-if="status === 'ready' && hits.length === 0"
                            class="px-3 py-6 text-center text-sm text-muted-foreground select-none"
                            data-testid="search-empty"
                        >
                            Nothing matches. Quoted phrases, <code>or</code> and a leading <code>-</code> to exclude all
                            work here.
                        </p>
                        <p
                            v-else-if="status === 'idle' && matchingCommands.length === 0"
                            class="px-3 py-6 text-center text-sm text-muted-foreground select-none"
                        >
                            Type to search every container you can read.
                        </p>
                    </CommandList>
                </ScrollArea>

                <div
                    class="note-key-hints flex shrink-0 items-center gap-3 border-t px-3 py-1.5 text-xs text-muted-foreground select-none"
                    aria-hidden="true"
                >
                    <span class="note-key-hint flex items-center gap-1"><CornerDownLeft class="size-3" /> open</span>
                    <span class="note-key-hint">↑↓ move</span>
                    <!--
                        Said where the results are, not in a banner somewhere else: an offline search
                        is over what this machine happens to hold (ADR 0041), so "nothing found" means
                        something different from what it usually means and the reader has to know.
                    -->
                    <span v-if="answeringOffline" class="ml-auto flex items-center gap-1" data-testid="search-offline">
                        <CloudOff class="size-3" /> searching this machine
                    </span>
                    <span v-else-if="hasMore" class="ml-auto">More results in the full search</span>
                </div>
            </Command>
        </DialogContent>
    </Dialog>
</template>
