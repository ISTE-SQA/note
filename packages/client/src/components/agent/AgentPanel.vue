<script setup lang="ts">
import ChatView from "@/components/agent/ChatView.vue";
import DraftChat from "@/components/agent/DraftChat.vue";
import { openContainer } from "@/components/search/navigate";
import { agentContext } from "@/lib/agent-context";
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
import {
    chatSession,
    ensurePanelChat,
    newPanelChat,
    panelChatId,
    panelChatPending,
    recentChats,
    refreshRecentChats,
    showPanelChat,
    startPanelChat
} from "@/state/agent";
import { agentRequests, closeAgentPanel } from "@/state/shell";
import { History, Maximize2, Plus, X } from "@lucide/vue";
import { nextTick, onMounted, ref, useTemplateRef, watch } from "vue";

/**
 * The agent, docked beside the panes (Note.md §6.1: "opens the AI agent in a split pane").
 *
 * The panel is a *view* of a chat container, not a place where chats live. Whatever conversation it
 * is showing has a row in the sidebar, a URL, an ACL and a place in search like everything else, and
 * the ⤢ button opens that same conversation as a tab — same session, same messages, more room. That
 * is the whole reason a chat is a container: the panel is convenient, not special.
 */
const view = useTemplateRef<InstanceType<typeof ChatView> | InstanceType<typeof DraftChat>>("view");
/** Set by the panel's own first open, while it is still deciding whether it has a chat to show. */
const opening = ref(true);

onMounted(() => {
    void open();
    void refreshRecentChats();
});

async function open(): Promise<void> {
    try {
        await ensurePanelChat();
    } finally {
        opening.value = false;
    }
    void nextTick(() => view.value?.focusComposer());
}

/**
 * Asking for the agent while it is already open means "put the cursor in the box" — which is what
 * double-tapping Shift a second time is for, and why the rail counts requests rather than toggling.
 */
watch(agentRequests, () => {
    void nextTick(() => view.value?.focusComposer());
});

function newChat(): void {
    newPanelChat();
    void nextTick(() => view.value?.focusComposer());
}

/**
 * The first message of a draft: the container is made now, the panel switches to it, and the message
 * goes into the session that was seeded by the response. The composer that sent it is unmounted by
 * that switch, which is safe — the text is already on its way, and the conversation it belongs to is
 * the one that replaces it.
 */
async function beginChat(text: string, model: string | null): Promise<void> {
    const containerId = await startPanelChat();
    if (!containerId) {
        return;
    }
    const session = chatSession(containerId);
    if (model) {
        void session.setModel(model);
    }
    session.send(text, { context: agentContext({ without: containerId }) });
}

async function showRecent(open: boolean): Promise<void> {
    if (open) {
        await refreshRecentChats();
    }
}
</script>

<template>
    <aside class="flex h-full min-h-0 flex-col bg-background" data-testid="agent-panel">
        <header class="flex h-9 shrink-0 items-center gap-0.5 border-b pr-1 pl-2.5">
            <h2 class="min-w-0 flex-1 truncate text-sm font-medium">Agent</h2>

            <Tooltip>
                <TooltipTrigger as-child>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="New chat"
                        data-testid="agent-new"
                        @click="newChat"
                    >
                        <Plus />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>New chat</TooltipContent>
            </Tooltip>

            <DropdownMenu @update:open="showRecent">
                <Tooltip>
                    <TooltipTrigger as-child>
                        <DropdownMenuTrigger as-child>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label="Recent chats"
                                data-testid="agent-history"
                            >
                                <History />
                            </Button>
                        </DropdownMenuTrigger>
                    </TooltipTrigger>
                    <TooltipContent>Recent chats</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end" class="w-72">
                    <DropdownMenuLabel>Recent chats</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                        v-for="chat in recentChats"
                        :key="chat.containerId"
                        class="truncate"
                        @select="showPanelChat(chat.containerId)"
                    >
                        {{ chat.title }}
                    </DropdownMenuItem>
                    <p v-if="recentChats.length === 0" class="px-2 py-1.5 text-sm text-muted-foreground">
                        No chats yet.
                    </p>
                </DropdownMenuContent>
            </DropdownMenu>

            <Tooltip>
                <TooltipTrigger as-child>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Open as a tab"
                        :disabled="!panelChatId"
                        data-testid="agent-expand"
                        @click="panelChatId && openContainer(panelChatId)"
                    >
                        <Maximize2 />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>Open as a tab</TooltipContent>
            </Tooltip>

            <Tooltip>
                <TooltipTrigger as-child>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Close the agent"
                        data-testid="agent-close"
                        @click="closeAgentPanel"
                    >
                        <X />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>Close</TooltipContent>
            </Tooltip>
        </header>

        <ChatView v-if="panelChatId" ref="view" :key="panelChatId" :chat-id="panelChatId" class="min-h-0 flex-1" />

        <!-- No chat yet: a draft, which is a whole composer rather than a message about waiting. The
             one moment worth saying something about is the round trip the first message pays for. -->
        <p
            v-else-if="opening || panelChatPending"
            class="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground"
        >
            Starting a chat…
        </p>

        <DraftChat v-else ref="view" class="min-h-0 flex-1" @send="beginChat" />
    </aside>
</template>
