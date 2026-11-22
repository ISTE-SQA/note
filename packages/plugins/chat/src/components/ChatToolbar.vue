<script setup lang="ts">
import { Button } from "@note/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from "@note/ui/dropdown-menu";
import { newChat, recentChats, refreshRecentChats, showChat } from "../lib/agent-tab.js";
import { chatSession } from "../lib/state.js";
import { logger, platform } from "../lib/context.js";
import { Check, FolderCog, History, MessageSquare, Plus, Settings2, Zap } from "@lucide/vue";
import type { AgentMode } from "@note/protocol";
import { computed, ref } from "vue";

/** The two platform preferences this plugin declared (`manifest.ts`), reactive. */
const preferences = platform().core.preferences.values;

/**
 * The four things the agent's tab can do that are not "say something": start a new conversation, go
 * back to an old one, say how much this one may do without asking, and say where the new ones land.
 *
 * They used to sit in the panel's header, beside a title that repeated the word "Agent" and a close
 * button the tab strip already has. What is left is these, floated over the top right corner of the
 * conversation — out of the way of the reading column, and in reach without a header of their own.
 *
 * `chatId` is absent in `DraftChat`, which is the toolbar over a conversation that does not exist
 * yet. The mode switch is still drawn there and writes the *default* instead, which is the setting
 * that would have decided what that conversation started as anyway.
 */
const props = defineProps<{ chatId?: string }>();

const session = computed(() => (props.chatId ? chatSession(props.chatId) : undefined));

/**
 * What this conversation is running as (ADR 0035).
 *
 * `auto` lets the assistant create, rename, move and fill containers without a word; `ask` offers
 * each of them first. Neither changes what it may *never* do — deleting still asks in both, and
 * nothing that reaches outside this system is offered in either — which is why the labels say what
 * happens rather than being a checkbox called "auto".
 */
const mode = computed<AgentMode>(
    () =>
        session.value?.chat.value?.effectiveMode ??
        (preferences.value.defaultAgentMode as AgentMode | undefined) ??
        "ask"
);

const modes: { value: AgentMode; label: string; hint: string }[] = [
    { value: "ask", label: "Ask before changing anything", hint: "Changes are offered, one at a time." },
    { value: "auto", label: "Make changes without asking", hint: "Deleting still asks. Nothing is ever sent." }
];

async function chooseMode(value: AgentMode): Promise<void> {
    if (session.value) {
        await session.value.setMode(value);
        return;
    }
    // No conversation yet: the same choice, made about the ones that come next.
    await platform().core.preferences.set({ defaultAgentMode: value });
}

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
const chatFolderId = computed(() => (preferences.value.defaultChatFolderId as string | undefined) ?? null);
const chatFolder = ref<string>();
const chatFolderName = computed(() => chatFolder.value ?? "a folder called Chats");

/**
 * The tree only holds what has been expanded, so the chosen folder is usually a stranger to it. Ask
 * for it when the menu opens rather than on mount: the name is wanted the moment it is read, and not
 * before.
 */
async function loadChatFolder(open: boolean): Promise<void> {
    const id = chatFolderId.value;
    if (open && id && !chatFolder.value) {
        chatFolder.value = (
            await platform()
                .containers.get(id)
                .catch((error: unknown) => {
                    logger.debug("could not read the folder new chats go to", error);
                    return undefined;
                })
        )?.title;
    }
}

async function chooseChatFolder(): Promise<void> {
    const picked = await platform().ui.pickContainer({ title: "Where new chats go", types: ["directory"] });
    if (!picked) {
        return;
    }
    await platform().core.preferences.set({ defaultChatFolderId: picked });
    const container = await platform()
        .containers.get(picked)
        .catch((error: unknown) => {
            logger.debug("could not read the folder just chosen for new chats", error);
            return undefined;
        });
    chatFolder.value = container?.title;
    platform().ui.toast(`New chats go to “${container?.title ?? "that folder"}”`, { kind: "success" });
}

/*
 * There is no "reset", on purpose. Clearing the pointer does not mean "back to the Chats folder" —
 * `ChatService.home` creates one unconditionally when the pointer is absent, so an account that
 * already has a Chats folder would get a second one called the same thing. Choosing that folder from
 * the picker is the same intent and leaves the tree alone.
 */
</script>

<template>
    <!--
        A row of its own at the top of the pane, not a layer over it. It floated (`absolute`, top right)
        over a transcript that reserved a strip for it with padding — but padding scrolls, so every
        message went underneath the buttons on its way up (reported 2026-09-15).
    -->
    <div class="flex shrink-0 items-center justify-end gap-0.5 px-1 pt-1" data-testid="chat-toolbar">
        <Button
            data-tip="New chat"
            variant="ghost"
            size="icon-sm"
            aria-label="New chat"
            data-testid="agent-new"
            @click="newChat"
        >
            <Plus />
        </Button>

        <DropdownMenu @update:open="showRecent">
            <!-- One trigger on the button, and the label is the directive: two `as-child` primitives
                 writing to the same element is what sent the rail's context menu off the top of the
                 window (`ViewGroupButton`). -->
            <DropdownMenuTrigger as-child>
                <Button
                    data-tip="Recent chats"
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
                    data-tip="Chat settings"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Chat settings"
                    data-testid="agent-settings"
                >
                    <Settings2 />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-80">
                <DropdownMenuLabel>{{ session ? "In this conversation" : "In new conversations" }}</DropdownMenuLabel>
                <DropdownMenuItem
                    v-for="option in modes"
                    :key="option.value"
                    class="items-start gap-2"
                    :data-testid="`agent-mode-${option.value}`"
                    @select="chooseMode(option.value)"
                >
                    <component
                        :is="option.value === mode ? Check : Zap"
                        class="mt-0.5 size-4 shrink-0"
                        :class="option.value === mode ? 'text-foreground' : 'text-transparent'"
                    />
                    <span class="min-w-0">
                        <span class="block truncate">{{ option.label }}</span>
                        <span class="block text-xs text-muted-foreground">{{ option.hint }}</span>
                    </span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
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
