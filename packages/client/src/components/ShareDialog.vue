<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { ScrollArea } from "@note/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Skeleton } from "@note/ui/skeleton";
import { api } from "@/state/auth";
import { containersById } from "@/state/containers";
import { closeSharing, leaveShare, saveGrants, sharingContainerId } from "@/state/sharing";
import { shareableLevels, type ContainerSharing, type PermissionLevel, type UserSummary } from "@note/protocol";
import { Loader2, Plus, X } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { toast } from "vue-sonner";

/**
 * Who a container is shared with, and — for its owner — the one place that is changed (ADR 0116).
 *
 * **One dialog for both audiences.** An owner edits the list; everybody else reads it. It could have
 * been two components and the second would be the first with the controls removed, which is how two
 * descriptions of one thing start disagreeing about what a share means. The platform decides which
 * it is (`mayManage`), the dialog draws it, and nothing here guesses.
 *
 * What it will not do is as much of the design as what it will:
 *
 * - **No `admin`.** A share says view, comment or edit. Authority over a subtree is ownership's, and
 *   ownership is not on offer here or anywhere.
 * - **Inherited grants are read-only, and say where they come from.** They belong to the folder
 *   above; the way to change one is to open that folder's dialog, which the row names.
 * - **A recipient's only write is leaving.** It can narrow what they reach and nothing else.
 */
const containerId = computed(() => sharingContainerId.value);
const container = computed(() => (containerId.value ? containersById.get(containerId.value) : undefined));
const open = computed(() => containerId.value !== undefined);

const sharing = ref<ContainerSharing | undefined>(undefined);
const loading = ref(false);
const saving = ref(false);

/**
 * The list being edited, held apart from what the server said.
 *
 * A dialog that wrote each change as it was made would send a request per keystroke of a level
 * dropdown and would have no way to say "no, put it back". The Save is what a person expects from a
 * list they have been editing, and it is one call: the platform replaces the grants wholesale
 * (`AclService.replaceGrants`), which is honest about what this screen is.
 */
const draft = ref<{ user: UserSummary; level: PermissionLevel }[]>([]);

/** Whatever has been typed into the picker, and what the directory answered. */
const query = ref("");
const matches = ref<UserSummary[]>([]);
const searching = ref(false);

watch(containerId, (id) => {
    sharing.value = undefined;
    draft.value = [];
    query.value = "";
    matches.value = [];
    if (id) {
        void load(id);
    }
});

async function load(id: string): Promise<void> {
    loading.value = true;
    try {
        const answer = await api.containerSharing(id);
        // Only for the container this is still about: opening one dialog while another's request is
        // in flight is a click apart in the tree.
        if (containerId.value !== id) {
            return;
        }
        sharing.value = answer;
        draft.value = answer.direct.map((entry) => ({ user: entry.user, level: entry.level }));
    } catch (error) {
        toast.error("Could not read who this is shared with", {
            description: error instanceof Error ? error.message : String(error)
        });
        closeSharing();
    } finally {
        loading.value = false;
    }
}

/* --- the picker ---------------------------------------------------------------------------------- */

let searchToken = 0;

watch(query, (value) => {
    const token = ++searchToken;
    const term = value.trim();
    if (term.length === 0) {
        matches.value = [];
        searching.value = false;
        return;
    }
    searching.value = true;
    void (async () => {
        try {
            const found = await api.listUsers({ q: term });
            if (token === searchToken) {
                matches.value = found;
            }
        } catch {
            // A directory that does not answer leaves the list as it was. There is nothing useful to
            // say about it here, and the Save below will fail loudly if it matters.
        } finally {
            if (token === searchToken) {
                searching.value = false;
            }
        }
    })();
});

/**
 * Who the picker may still offer: everybody the directory found, less the owner and anybody already
 * on the list. Filtered here rather than by the server, which does not know what is on this screen.
 */
const offerable = computed(() => {
    const taken = new Set([sharing.value?.owner.id, ...draft.value.map((entry) => entry.user.id)]);
    return matches.value.filter((person) => !taken.has(person.id));
});

function add(person: UserSummary): void {
    // `view` to start with, always. A dialog that defaulted to `edit` would be handing out writing
    // rights to whoever pressed Enter twice, and widening a share afterwards is one dropdown.
    draft.value = [...draft.value, { user: person, level: "view" }];
    query.value = "";
    matches.value = [];
}

/**
 * The address, when it says something the name does not.
 *
 * An account whose display name *is* its address — every account made by a script, which on a
 * development instance is most of them — was drawn as that address twice on one row, once in the
 * text colour and once in the muted one, which reads as a rendering fault.
 */
function addressOf(person: UserSummary): string {
    return person.displayName.trim().toLowerCase() === person.email.trim().toLowerCase() ? "" : person.email;
}

function remove(userId: string): void {
    draft.value = draft.value.filter((entry) => entry.user.id !== userId);
}

function setLevel(userId: string, level: PermissionLevel): void {
    draft.value = draft.value.map((entry) => (entry.user.id === userId ? { ...entry, level } : entry));
}

const levelLabels: Record<PermissionLevel, string> = {
    view: "Can view",
    edit: "Can edit",
    // Neither of these is on offer — `comment` because nothing in the product has comments yet,
    // `admin` because authority over a subtree is ownership's — and both are still named, so a grant
    // that already says one is shown as what it is rather than as a blank dropdown.
    comment: "Can comment (legacy)",
    admin: "Full access (legacy)"
};

/** Whether this level is one somebody may still choose, as against one a row already carries. */
function offered(level: PermissionLevel): boolean {
    return (shareableLevels as readonly string[]).includes(level);
}

const dirty = computed(() => {
    const before = (sharing.value?.direct ?? []).map((entry) => `${entry.user.id}:${entry.level}`).sort();
    const after = draft.value.map((entry) => `${entry.user.id}:${entry.level}`).sort();
    return before.join("|") !== after.join("|");
});

async function save(): Promise<void> {
    const id = containerId.value;
    if (!id) {
        return;
    }
    saving.value = true;
    try {
        await saveGrants(
            id,
            draft.value.map((entry) => ({ subjectId: entry.user.id, level: entry.level }))
        );
        closeSharing();
    } catch (error) {
        toast.error("Could not save the sharing settings", {
            description: error instanceof Error ? error.message : String(error)
        });
    } finally {
        saving.value = false;
    }
}

async function leave(): Promise<void> {
    const id = containerId.value;
    if (id) {
        closeSharing();
        await leaveShare(id);
    }
}
</script>

<template>
    <Dialog :open="open" @update:open="(value: boolean) => !value && closeSharing()">
        <DialogContent class="sm:max-w-lg" data-testid="share-dialog">
            <DialogHeader class="min-w-0">
                <DialogTitle class="truncate">Share “{{ container?.title || "Untitled" }}”</DialogTitle>
                <DialogDescription>
                    <template v-if="sharing?.mayManage">
                        Everything inside this is shared too. People you add cannot share it on.
                    </template>
                    <template v-else-if="sharing">Shared by {{ sharing.owner.displayName }}.</template>
                    <template v-else>&nbsp;</template>
                </DialogDescription>
            </DialogHeader>

            <div v-if="loading" class="flex flex-col gap-2 py-2">
                <Skeleton class="h-9 w-full" />
                <Skeleton class="h-9 w-2/3" />
            </div>

            <!--
                `min-w-0` all the way down, and it is load-bearing rather than tidy. `DialogContent`
                is a grid, and a grid column is at least the min-content of what is in it: an address
                like `test-1787922216649-disposable@example.test` is one unbreakable word, so the row
                holding it made the column 564px wide inside a 512px dialog and everything that fills
                its width — the search box, the level dropdown, the remove button — was drawn past the
                right edge, over the page. `truncate` alone does not stop it: an item's min-content
                still reaches the column that sizes it. Zeroing the minimum at each flex level is what
                lets the ellipsis do its job.
            -->
            <div v-else-if="sharing" class="flex min-w-0 flex-col gap-4">
                <!-- The picker. Only for the owner: nobody else can act on what it would find. -->
                <div v-if="sharing.mayManage" class="flex min-w-0 flex-col gap-2">
                    <Label for="share-search">Add someone</Label>
                    <div class="relative">
                        <Input
                            id="share-search"
                            v-model="query"
                            placeholder="Search by name or address"
                            autocomplete="off"
                            data-testid="share-search"
                        />
                        <Loader2
                            v-if="searching"
                            class="absolute top-2.5 right-2 size-4 animate-spin text-muted-foreground"
                        />
                    </div>
                    <!--
                        The results are a list under the box rather than a popover: the dialog is
                        already a layer, and a menu over a dialog over a sidebar is where a click
                        lands on the wrong one of the three.

                        The bound is on the *viewport*, not on this box: a `max-h` on a ScrollArea
                        leaves its `height: 100%` viewport with nothing definite to resolve against,
                        so it takes its content's height and scrolls nothing — and here, where nothing
                        above it clips, twenty-five matches were drawn straight down over the dialog
                        and out of the bottom of it.
                    -->
                    <div
                        v-if="query.trim().length > 0"
                        class="overflow-hidden rounded-md border"
                        data-testid="share-matches"
                    >
                        <ScrollArea class="[&>[data-slot=scroll-area-viewport]]:max-h-56">
                            <button
                                v-for="person in offerable"
                                :key="person.id"
                                type="button"
                                class="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                                :data-user-id="person.id"
                                @click="add(person)"
                            >
                                <Plus class="size-4 shrink-0 text-muted-foreground" />
                                <span class="truncate">{{ person.displayName }}</span>
                                <span
                                    v-if="addressOf(person)"
                                    class="ml-auto truncate pl-2 text-xs text-muted-foreground"
                                >
                                    {{ addressOf(person) }}
                                </span>
                            </button>
                            <p
                                v-if="offerable.length === 0 && !searching"
                                class="px-3 py-2 text-sm text-muted-foreground"
                            >
                                Nobody else by that name.
                            </p>
                        </ScrollArea>
                    </div>
                </div>

                <!-- Who has it now. The owner first, because "who is this" is the question underneath
                     every other row in the list. -->
                <div class="flex min-w-0 flex-col gap-1" data-testid="share-people">
                    <div class="flex h-10 min-w-0 items-center gap-2 px-1 text-sm">
                        <span class="max-w-[45%] shrink-0 truncate">{{ sharing.owner.displayName }}</span>
                        <span v-if="addressOf(sharing.owner)" class="min-w-0 truncate text-xs text-muted-foreground">
                            {{ addressOf(sharing.owner) }}
                        </span>
                        <span class="ml-auto shrink-0 text-xs text-muted-foreground">Owner</span>
                    </div>

                    <div
                        v-for="entry in draft"
                        :key="entry.user.id"
                        class="flex h-10 min-w-0 items-center gap-2 px-1 text-sm"
                        :data-user-id="entry.user.id"
                    >
                        <span class="max-w-[45%] shrink-0 truncate">{{ entry.user.displayName }}</span>
                        <span
                            v-if="addressOf(entry.user)"
                            class="hidden min-w-0 truncate text-xs text-muted-foreground sm:inline"
                        >
                            {{ addressOf(entry.user) }}
                        </span>
                        <div class="ml-auto flex shrink-0 items-center gap-1">
                            <Select
                                v-if="sharing.mayManage"
                                :model-value="entry.level"
                                @update:model-value="(value) => setLevel(entry.user.id, value as PermissionLevel)"
                            >
                                <SelectTrigger class="h-8 w-36" :data-testid="`share-level-${entry.user.id}`">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem v-for="level in shareableLevels" :key="level" :value="level">
                                        {{ levelLabels[level] }}
                                    </SelectItem>
                                    <!-- A level this dialog no longer offers stays selectable while it
                                         is what the row already says, so a grant made before it came
                                         off the list can be looked at without being rewritten. -->
                                    <SelectItem v-if="!offered(entry.level)" :value="entry.level">
                                        {{ levelLabels[entry.level] }}
                                    </SelectItem>
                                </SelectContent>
                            </Select>
                            <span v-else class="text-xs text-muted-foreground">{{ levelLabels[entry.level] }}</span>
                            <Button
                                v-if="sharing.mayManage"
                                variant="ghost"
                                size="icon"
                                class="size-8"
                                :aria-label="`Stop sharing with ${entry.user.displayName}`"
                                :data-testid="`share-remove-${entry.user.id}`"
                                @click="remove(entry.user.id)"
                            >
                                <X class="size-4" />
                            </Button>
                        </div>
                    </div>

                    <p v-if="draft.length === 0" class="px-1 py-2 text-sm text-muted-foreground">
                        Nobody else, so far.
                    </p>
                </div>

                <!-- What reaches this from further up. Never editable here: the grant belongs to that
                     folder, and the row says which one so it can be found. -->
                <div v-if="sharing.inherited.length > 0" class="flex min-w-0 flex-col gap-1 border-t pt-3">
                    <p class="px-1 text-xs font-medium text-muted-foreground">Through a folder above</p>
                    <div
                        v-for="entry in sharing.inherited"
                        :key="`${entry.containerId}:${entry.user.id}`"
                        class="flex h-8 min-w-0 items-center gap-2 px-1 text-sm"
                        data-testid="share-inherited"
                    >
                        <span class="truncate">{{ entry.user.displayName }}</span>
                        <span class="ml-auto shrink-0 text-xs text-muted-foreground">
                            {{ levelLabels[entry.level] }}<template v-if="entry.via"> · {{ entry.via }}</template>
                        </span>
                    </div>
                </div>
            </div>

            <DialogFooter class="gap-2 sm:justify-between">
                <!-- The recipient's one write, at the far end from the owner's, because it is the
                     other person's action entirely. -->
                <Button v-if="sharing && !sharing.mayManage" variant="ghost" data-testid="share-leave" @click="leave">
                    Remove from shared with me
                </Button>
                <span v-else />
                <div class="flex gap-2">
                    <Button variant="ghost" @click="closeSharing">{{ sharing?.mayManage ? "Cancel" : "Close" }}</Button>
                    <Button
                        v-if="sharing?.mayManage"
                        :disabled="!dirty || saving"
                        data-testid="share-save"
                        @click="save"
                    >
                        <Loader2 v-if="saving" class="size-4 animate-spin" />
                        Save
                    </Button>
                </div>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
