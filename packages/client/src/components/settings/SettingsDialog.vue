<script setup lang="ts">
import AccountSection from "@/components/settings/AccountSection.vue";
import AdminSection from "@/components/settings/AdminSection.vue";
import DownloadsSection from "@/components/settings/DownloadsSection.vue";
import GeneralSection from "@/components/settings/GeneralSection.vue";
import StorageSection from "@/components/settings/StorageSection.vue";
import VpnSection from "@/components/settings/VpnSection.vue";
import NotificationsSection from "@/components/settings/NotificationsSection.vue";
import PluginsSection from "@/components/settings/PluginsSection.vue";
import TokensSection from "@/components/settings/TokensSection.vue";
import TrashSection from "@/components/settings/TrashSection.vue";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@note/ui/dialog";
import { ScrollArea } from "@note/ui/scroll-area";
import { cn } from "@note/ui/lib/utils";
import { currentUser } from "@/state/auth";
import { offlineSupported } from "@/lib/offline";
import { compact } from "@/state/mobile";
import { Button } from "@note/ui/button";
import { settingsOpen, settingsSection, type SettingsSection } from "@/state/settings";
import {
    ArrowLeft,
    Bell,
    ChevronRight,
    HardDrive,
    KeyRound,
    MonitorDown,
    Network,
    Puzzle,
    Settings,
    Shield,
    Trash2,
    User
} from "@lucide/vue";
import { computed, ref, watch, type Component } from "vue";

/**
 * The settings dialog (Note.md §6.4): a modal with its sections listed on the left.
 *
 * Sections are components chosen by a key rather than routes. Settings are a modal over whatever the
 * user was doing — a route would put them in the history and make the back button close a dialog,
 * which is not what a back button means here. When Milestone 5 gives settings a deep link, that link
 * will set this key.
 *
 * Everything below `Admin` degrades by role rather than by hiding failures: `Admin` is not rendered
 * at all for a member (they cannot use any of it), while `Plugins` is rendered and says who can
 * change what — a member's shell loads plugins, so the section is meaningful to them even though
 * every mutation on it is an administrator's.
 */

interface SectionEntry {
    key: SettingsSection;
    label: string;
    icon: Component;
    component: Component;
    adminOnly?: boolean;
    /** Only in the desktop app: it is a question about this machine's disk, and a browser has none. */
    desktopOnly?: boolean;
}

const allSections: SectionEntry[] = [
    { key: "general", label: "General", icon: Settings, component: GeneralSection },
    { key: "notifications", label: "Notifications", icon: Bell, component: NotificationsSection },
    { key: "trash", label: "Trash", icon: Trash2, component: TrashSection },
    // Everywhere, not only in the desktop app (ADR 0163): what an account stores on the server is a
    // question a browser can ask too. The offline copy's controls inside it are still desktop-only.
    { key: "storage", label: "Storage", icon: HardDrive, component: StorageSection },
    { key: "vpn", label: "VPN", icon: Network, component: VpnSection, desktopOnly: true },
    { key: "downloads", label: "Desktop app", icon: MonitorDown, component: DownloadsSection },
    { key: "account", label: "Account", icon: User, component: AccountSection },
    { key: "tokens", label: "Access tokens", icon: KeyRound, component: TokensSection },
    { key: "plugins", label: "Plugins", icon: Puzzle, component: PluginsSection },
    { key: "admin", label: "Admin", icon: Shield, component: AdminSection, adminOnly: true }
];

const sections = computed(() =>
    allSections.filter(
        (section) =>
            (!section.adminOnly || currentUser.value?.role === "admin") && (!section.desktopOnly || offlineSupported())
    )
);

const active = computed(
    () => sections.value.find((section) => section.key === settingsSection.value) ?? sections.value[0]!
);

function show(key: SettingsSection): void {
    settingsSection.value = key;
    listing.value = false;
}

/**
 * On a phone (`compact`) the two columns do not fit: the section list took half of 358 pixels and the
 * section itself wrapped a word to a line beside it. There the dialog is the whole screen and the two
 * columns are two steps — the list of sections, then the one picked, with a way back — which is how
 * every phone's settings read.
 *
 * It opens on the list unless it was opened *at* a section (`openSettings("trash")`), which is a
 * request to see that one.
 */
const listing = ref(true);

/**
 * Escape — and the Android back button, which the shell turns into one (`state/back.ts`) — takes a
 * phone from a section back to the list, as every phone's settings do. It closed the whole dialog,
 * so a person who had opened Notifications to change one switch was thrown out of Settings with it.
 */
function backToList(event: KeyboardEvent): void {
    if (compact.value && !listing.value) {
        event.preventDefault();
        listing.value = true;
    }
}
watch(settingsOpen, (open) => {
    if (open) {
        listing.value = settingsSection.value === "general";
    }
});
</script>

<template>
    <Dialog v-model:open="settingsOpen">
        <!--
            **Chrome, from edge to edge.** Everything this dialog draws is the app talking about itself
            — section names, the sentence under each one, the label beside a switch — and none of it is
            anything a person copies, so a drag across a settings page used to paint half a paragraph
            blue for nothing. What *is* worth copying is the handful of values in here: an address, an
            id, a token, an origin, a version. Those carry `select-text` at the element, which beats
            this by being the child's own declaration rather than an inherited one.
        -->
        <DialogContent
            :class="
                cn(
                    'flex h-[46rem] max-h-[92vh] w-full select-none flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl',
                    compact &&
                        'top-0 left-0 h-dvh max-h-dvh max-w-full translate-x-0 translate-y-0 rounded-none border-0'
                )
            "
            data-slot="settings-dialog"
            @escape-key-down="backToList"
        >
            <DialogHeader v-if="!compact" class="border-b px-5 py-3">
                <DialogTitle>Settings</DialogTitle>
                <DialogDescription class="sr-only">
                    Theme, account, plugins and instance administration.
                </DialogDescription>
            </DialogHeader>

            <!-- The phone's two steps: the list, then one section with a way back to it. -->
            <template v-if="compact">
                <DialogHeader
                    class="flex h-(--note-head) shrink-0 flex-row items-center gap-1 border-b pr-12 pl-2 text-left"
                >
                    <Button
                        v-if="!listing"
                        variant="ghost"
                        size="icon"
                        class="size-8 shrink-0 text-muted-foreground"
                        aria-label="Back to all settings"
                        data-tip="Back to all settings"
                        data-testid="settings-back"
                        @click="listing = true"
                    >
                        <ArrowLeft class="size-4" />
                    </Button>
                    <DialogTitle class="truncate px-2 text-lg">{{ listing ? "Settings" : active.label }}</DialogTitle>
                    <DialogDescription class="sr-only">
                        Theme, account, plugins and instance administration.
                    </DialogDescription>
                </DialogHeader>
                <ScrollArea class="min-h-0 flex-1">
                    <nav v-if="listing" class="flex flex-col p-2" aria-label="Settings sections">
                        <button
                            v-for="section in sections"
                            :key="section.key"
                            type="button"
                            class="flex h-13 items-center gap-3 rounded-lg px-3 text-left text-[0.9375rem] active:bg-accent"
                            :data-section="section.key"
                            @click="show(section.key)"
                        >
                            <component :is="section.icon" class="size-5 text-muted-foreground" />
                            <span class="flex-1">{{ section.label }}</span>
                            <ChevronRight class="size-4 text-muted-foreground" />
                        </button>
                    </nav>
                    <div v-else class="p-4">
                        <component :is="active.component" />
                    </div>
                </ScrollArea>
            </template>

            <div v-else class="flex min-h-0 flex-1">
                <!--
                    A `ScrollArea` for a column of ten buttons, because the dialog is `max-h-[92vh]` and
                    the box above is `overflow-hidden`: on a short window — a laptop in a meeting, or a
                    larger base font — the last sections were cut off flat with nothing to reach them
                    with. It scrolls in the pane's own component like everything else here rather than
                    growing a second kind of scrollbar for the one case that needs one.
                -->
                <ScrollArea class="w-52 shrink-0 border-r">
                    <nav class="flex flex-col gap-1 p-2" aria-label="Settings sections">
                        <button
                            v-for="section in sections"
                            :key="section.key"
                            type="button"
                            :aria-current="section.key === active.key ? 'page' : undefined"
                            :class="
                                cn(
                                    'flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground',
                                    section.key === active.key && 'bg-accent font-medium text-accent-foreground'
                                )
                            "
                            @click="show(section.key)"
                        >
                            <component :is="section.icon" class="size-4" />
                            {{ section.label }}
                        </button>
                    </nav>
                </ScrollArea>

                <!--
                    `min-w-0` because this is the shrinking half of a row: without it the flex item's
                    automatic minimum is its content's, so one long line inside a section — a deep path
                    in the trash, a token, an origin — widens this pane past the dialog, which clips it
                    and takes the buttons on the right of every row with it. Truncation inside a section
                    can only work once the pane itself is allowed to be narrower than what it holds.
                -->
                <ScrollArea class="min-h-0 min-w-0 flex-1">
                    <div class="p-5">
                        <!-- The dialog's content is unmounted when it closes, so a section that loads
                             from the API does so again on every open rather than showing a list that
                             stopped being true while the dialog was shut. -->
                        <component :is="active.component" />
                    </div>
                </ScrollArea>
            </div>
        </DialogContent>
    </Dialog>
</template>
