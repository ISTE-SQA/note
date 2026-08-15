<script setup lang="ts">
import { Button } from "@/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { newChat, recentChats, refreshRecentChats, showChat } from "@/state/agent";
import { updateUserSettings, userSettings } from "@/state/auth";
import { containersById, ensureContainer } from "@/state/containers";
import { requestContainer } from "@/state/picker";
import { vTooltip } from "@/state/tooltip";
import { FolderCog, History, MessageSquare, Plus, Settings2 } from "@lucide/vue";
import { computed } from "vue";
import { toast } from "vue-sonner";

/**
 * The three things the agent's tab can do that are not "say something": start a new conversation, go
 * back to an old one, and say where the new ones should land.
 *
 * They used to sit in the panel's header, beside a title that repeated the word "Agent" and a close
 * button the tab strip already has. What is left is these, floated over the top right corner of the
 * conversation — out of the way of the reading column, and in reach without a header of their own.
 */
async function showRecent(open: boolean): Promise<void> {
    if (open) {
        await refreshRecentChats();
    }
}

/**
 * Where a chat with no place of its own goes (`ChatService.home`).
 *
 * This was a context-menu item on every folder in the sidebar — "New chats go here" — which put a
 * question about *chats* in front of somebody right-clicking a folder about something else, and hid
 * it from everybody who was actually in a conversation and wondering where it had been filed. It is
 * a setting, and this is the only surface that is about chats, so it lives here.
 */
const chatFolderId = computed(() => userSettings.value.defaultChatFolderId ?? null);
const chatFolder = computed(() => (chatFolderId.value ? containersById.get(chatFolderId.value) : undefined));
const chatFolderName = computed(() => chatFolder.value?.title ?? "a folder called Chats");

/**
 * The tree only holds what has been expanded, so the chosen folder is usually a stranger to it. Ask
 * for it when the menu opens rather than on mount: the name is wanted the moment it is read, and not
 * before.
 */
async function loadChatFolder(open: boolean): Promise<void> {
    const id = chatFolderId.value;
    if (open && id && !chatFolder.value) {
        await ensureContainer(id).catch(() => undefined);
    }
}

async function chooseChatFolder(): Promise<void> {
    const picked = await requestContainer({ title: "Where new chats go", types: ["directory"] });
    if (!picked) {
        return;
    }
    await updateUserSettings({ defaultChatFolderId: picked });
    const container = await ensureContainer(picked).catch(() => undefined);
    toast.success(`New chats go to “${container?.title ?? "that folder"}”`);
}

/*
 * There is no "reset", on purpose. Clearing the pointer does not mean "back to the Chats folder" —
 * `ChatService.home` creates one unconditionally when the pointer is absent, so an account that
 * already has a Chats folder would get a second one called the same thing. Choosing that folder from
 * the picker is the same intent and leaves the tree alone.
 */
</script>

<template>
    <div class="absolute top-1 right-1 z-10 flex items-center gap-0.5" data-testid="chat-toolbar">
        <Tooltip>
            <TooltipTrigger as-child>
                <Button variant="ghost" size="icon-sm" aria-label="New chat" data-testid="agent-new" @click="newChat">
                    <Plus />
                </Button>
            </TooltipTrigger>
            <TooltipContent>New chat</TooltipContent>
        </Tooltip>

        <DropdownMenu @update:open="showRecent">
            <!-- One trigger on the button, and the label is the directive: two `as-child` primitives
                 writing to the same element is what sent the rail's context menu off the top of the
                 window (`ViewGroupButton`). -->
            <DropdownMenuTrigger as-child>
                <Button
                    v-tooltip="'Recent chats'"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Recent chats"
                    data-testid="agent-history"
                >
                    <History />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-72">
                <DropdownMenuLabel>Recent chats</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                    v-for="chat in recentChats"
                    :key="chat.containerId"
                    @select="showChat(chat.containerId)"
                >
                    <MessageSquare class="size-4 shrink-0 text-muted-foreground" />
                    <span class="truncate">{{ chat.title }}</span>
                </DropdownMenuItem>
                <p v-if="recentChats.length === 0" class="px-2 py-1.5 text-sm text-muted-foreground">No chats yet.</p>
            </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu @update:open="loadChatFolder">
            <DropdownMenuTrigger as-child>
                <Button
                    v-tooltip="'Chat settings'"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Chat settings"
                    data-testid="agent-settings"
                >
                    <Settings2 />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-72">
                <DropdownMenuLabel>New chats go to</DropdownMenuLabel>
                <p class="truncate px-2 pb-1.5 text-sm text-muted-foreground" data-testid="chat-folder-name">
                    {{ chatFolderName }}
                </p>
                <DropdownMenuSeparator />
                <DropdownMenuItem data-testid="chat-folder-choose" @select="chooseChatFolder">
                    <FolderCog class="size-4 shrink-0 text-muted-foreground" />
                    Choose a folder…
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    </div>
</template>
