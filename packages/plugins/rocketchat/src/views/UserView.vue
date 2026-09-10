<script setup lang="ts">
import StatusDot from "../components/StatusDot.vue";
import { avatarColours, initialsOf } from "../lib/avatar";
import type { ContainerContext } from "@note/plugin-api";
import { computed, ref } from "vue";

/**
 * A person on a chat server (§7.7): their face, who they are, what they are doing, and the way to
 * start talking to them.
 *
 * The face is the point of the page and is drawn large, because that is what a profile is *for* —
 * recognising somebody. Clicking it opens the shell's viewer at the size of the window (§3.3), which
 * is the same gesture as every other picture in the product; the mirrored avatar is often larger than
 * the 96px it is shown at here, and a face is a thing people want to see properly.
 *
 * What this view deliberately does not have is a form. A person is somebody else's record — their
 * name, their status line and their photograph belong to the chat server, and the mirror is one-way
 * and last-write-wins like every other (D3). The one thing this view *does* is start a conversation,
 * which is an action rather than an edit.
 */
const props = defineProps<{ ctx: ContainerContext }>();

interface Person {
    username: string;
    name: string;
    status: string;
    statusText: string;
    email: string;
    roles: string[];
    avatarBlobId?: string;
    avatarIn?: string;
    self?: boolean;
}

const person = computed<Person>(() => {
    const config = (props.ctx.container.value.config as Record<string, unknown> | null) ?? {};
    const text = (key: string): string => (typeof config[key] === "string" ? (config[key] as string) : "");
    return {
        username: text("username"),
        name: text("name"),
        status: text("status") || "offline",
        statusText: text("statusText"),
        email: text("email"),
        roles: Array.isArray(config.roles) ? (config.roles as string[]) : [],
        avatarBlobId: text("avatarBlobId") || undefined,
        avatarIn: text("avatarIn") || undefined,
        self: config.self === true
    };
});

const title = computed(() => person.value.name || person.value.username || props.ctx.container.value.title);
const avatarUrl = computed(() => {
    const { avatarBlobId, avatarIn } = person.value;
    return avatarBlobId && avatarIn ? props.ctx.blobs.contentUrl(avatarBlobId, avatarIn) : "";
});
const colours = computed(() => avatarColours(person.value.username, person.value.name));
const statusLabel = computed(
    () => ({ online: "Online", away: "Away", busy: "Busy", offline: "Offline" })[person.value.status] ?? "Offline"
);

const busy = ref(false);
const failure = ref("");

/**
 * "Start a chat", which is one call and then a tab.
 *
 * The service does the talking — creating the room upstream is a write to somebody else's system and
 * therefore never the browser's to make (D4) — and hands back the container it mirrored, which is
 * what gets opened. A person the mirror could not place is a message rather than a dead button.
 */
async function startChat(): Promise<void> {
    if (busy.value) {
        return;
    }
    busy.value = true;
    failure.value = "";
    try {
        const answer = (await props.ctx.rpc({
            containerId: props.ctx.containerId,
            action: "startDirectMessage"
        })) as { containerId?: string };
        if (answer.containerId) {
            props.ctx.ui.open(answer.containerId);
        } else {
            failure.value = "The conversation was opened on the server, but has not been mirrored here yet.";
        }
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        busy.value = false;
    }
}

function showFace(): void {
    if (!avatarUrl.value) {
        return;
    }
    props.ctx.ui.previewImage({
        src: avatarUrl.value,
        alt: title.value,
        caption: `${title.value} · @${person.value.username}`
    });
}

const compact = computed(() => props.ctx.mode === "embed" || props.ctx.mode === "sidebar");
</script>

<template>
    <div
        :class="['chat-person flex flex-col gap-4 text-[0.875rem]', compact ? 'p-3' : 'h-full p-6']"
        data-slot="chat-person"
        :data-mode="ctx.mode"
    >
        <div class="flex items-start gap-4">
            <!-- The face, and the status on it: the same badge a transcript wears, at the size a
                 profile deserves. -->
            <div class="relative shrink-0">
                <button
                    v-if="avatarUrl"
                    type="button"
                    :class="[
                        'block cursor-zoom-in overflow-hidden rounded-2xl border border-border p-0',
                        compact ? 'size-16' : 'size-24'
                    ]"
                    :aria-label="`Show ${title}'s picture`"
                    data-testid="person-avatar"
                    @click="showFace"
                >
                    <img :src="avatarUrl" :alt="title" class="size-full object-cover" />
                </button>
                <span
                    v-else
                    :class="[
                        'flex items-center justify-center rounded-2xl font-semibold',
                        compact ? 'size-16 text-[1.1rem]' : 'size-24 text-[1.6rem]'
                    ]"
                    :style="colours"
                    aria-hidden="true"
                >
                    {{ initialsOf(person.name, person.username) }}
                </span>
                <StatusDot
                    :status="person.status"
                    size="md"
                    class="absolute right-0 bottom-0 translate-x-[15%] translate-y-[15%]"
                />
            </div>

            <div class="flex min-w-0 flex-col gap-1">
                <h1 :class="['leading-tight font-semibold', compact ? 'text-[1rem]' : 'text-[1.35rem]']">
                    {{ title }}
                    <span v-if="person.self" class="ml-1 align-middle text-[0.75rem] text-muted-foreground">
                        (you)
                    </span>
                </h1>
                <p class="text-muted-foreground">@{{ person.username }}</p>
                <p class="flex items-center gap-1.5">
                    <StatusDot :status="person.status" :ring="false" />
                    <span class="text-muted-foreground">{{ statusLabel }}</span>
                    <!-- The line somebody wrote about themselves, beside the state the server infers.
                         Two different facts, and a client that shows only one of them is the reason
                         nobody knows you are on holiday. -->
                    <span v-if="person.statusText" class="min-w-0 truncate">— {{ person.statusText }}</span>
                </p>
            </div>
        </div>

        <dl v-if="person.email || person.roles.length > 0" class="flex flex-col gap-1.5">
            <div v-if="person.email" class="flex gap-2">
                <dt class="w-16 shrink-0 select-none text-muted-foreground">Mail</dt>
                <dd class="min-w-0 truncate">{{ person.email }}</dd>
            </div>
            <div v-if="person.roles.length > 0" class="flex gap-2">
                <dt class="w-16 shrink-0 select-none text-muted-foreground">Roles</dt>
                <dd class="flex min-w-0 flex-wrap gap-1">
                    <span
                        v-for="role in person.roles"
                        :key="role"
                        class="rounded-full border border-border px-2 py-[0.05rem] text-[0.75rem] text-muted-foreground"
                    >
                        {{ role }}
                    </span>
                </dd>
            </div>
        </dl>

        <div v-if="!person.self" class="flex items-center gap-2">
            <button
                type="button"
                class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-primary px-3 text-[0.8125rem] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
                :disabled="busy"
                data-testid="person-start-chat"
                @click="startChat"
            >
                {{ busy ? "Opening…" : "Start a chat" }}
            </button>
        </div>
        <p v-if="failure" class="text-destructive">{{ failure }}</p>
    </div>
</template>
