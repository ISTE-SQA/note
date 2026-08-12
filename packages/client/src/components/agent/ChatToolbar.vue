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
import { vTooltip } from "@/state/tooltip";
import { History, MessageSquare, Plus } from "@lucide/vue";

/**
 * The two things the agent's tab can do that are not "say something": start a new conversation, and
 * go back to an old one.
 *
 * They used to sit in the panel's header, beside a title that repeated the word "Agent" and a close
 * button the tab strip already has. What is left is these two, floated over the top right corner of
 * the conversation — out of the way of the reading column, and in reach without a header of their own.
 */
async function showRecent(open: boolean): Promise<void> {
    if (open) {
        await refreshRecentChats();
    }
}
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
    </div>
</template>
