<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import { inviteeOf, searchContacts, sentLabel, typedContact } from "./invitations";
import { inviteeKey, type Invitee } from "./model";
import type { Contact, ContainerContext } from "@note/plugin-api";
import { computed, nextTick, ref, watch } from "vue";

/**
 * Who is coming, and **how each of them will hear about it** (§7.9).
 *
 * The second half is the part worth arguing about. An invitation is not one thing: a colleague on the
 * chat server gets a message, somebody with only an address gets a mail with an `.ics` in it, and
 * which of those is going to happen is a fact about the guest list that a person must be able to see
 * *before* pressing send — not a surprise afterwards, and not a preference buried in a setting. So
 * every row says its channel, and the button says how many will go out by each.
 *
 * People come from `contacts.search`, which every plugin that knows people answers (chat: everybody
 * who has spoken; mail: everybody who has written). **Anything typed that nobody knows is a contact
 * too** — an address is a way to reach a person whether or not this product has met them, and a guest
 * list that could only hold people already in a mirror would be useless for the first mail you send
 * anyone.
 */
const props = defineProps<{
    ctx: ContainerContext;
    invitees: Invitee[];
    editable: boolean;
    /** True while invitations are going out, so the whole field can go quiet. */
    sending?: boolean;
}>();

const emit = defineEmits<{
    add: [Invitee];
    remove: [Invitee];
    send: [];
}>();

const query = ref("");
const open = ref(false);
const found = ref<Contact[]>([]);
const searching = ref(false);
const providers = ref(0);
const highlighted = ref(0);
const box = ref<HTMLElement>();

const locale = props.ctx.platform.locale;

/** Already on the list, so the suggestions do not offer somebody twice. */
const taken = computed(() => new Set(props.invitees.map((invitee) => inviteeKey(invitee))));

const suggestions = computed(() =>
    found.value.filter((contact) => !taken.value.has(`${contact.channel}:${contact.address.toLowerCase()}`))
);

/** What the typed line means when it matches nobody — the "somebody new" case, offered explicitly. */
const typed = computed(() => {
    const contact = typedContact(query.value);
    if (!contact || taken.value.has(`${contact.channel}:${contact.address.toLowerCase()}`)) {
        return undefined;
    }
    return suggestions.value.some((hit) => hit.address.toLowerCase() === contact.address.toLowerCase())
        ? undefined
        : contact;
});

const rows = computed<Contact[]>(() => (typed.value ? [...suggestions.value, typed.value] : suggestions.value));

const pending = computed(() => props.invitees.filter((invitee) => !invitee.sentAt));
const byChannel = computed(() => ({
    mail: pending.value.filter((invitee) => invitee.channel === "mail").length,
    chat: pending.value.filter((invitee) => invitee.channel === "chat").length
}));

/**
 * What the send button says, in full: "Send 2 invitations — 1 mail, 1 message". A count alone would
 * leave the person to work out what is about to leave the building.
 */
const sendLabel = computed(() => {
    const { mail, chat } = byChannel.value;
    const parts = [
        mail > 0 ? `${mail} mail${mail === 1 ? "" : "s"}` : "",
        chat > 0 ? `${chat} message${chat === 1 ? "" : "s"}` : ""
    ].filter(Boolean);
    const total = pending.value.length;
    return `Send ${total} invitation${total === 1 ? "" : "s"}${parts.length > 0 ? ` — ${parts.join(", ")}` : ""}`;
});

let sequence = 0;

async function look(): Promise<void> {
    const mine = ++sequence;
    searching.value = true;
    try {
        const answer = await searchContacts(props.ctx, query.value.trim());
        // A slower earlier search must not overwrite a faster later one.
        if (mine === sequence) {
            found.value = answer.contacts;
            providers.value = answer.providers;
            highlighted.value = 0;
        }
    } finally {
        if (mine === sequence) {
            searching.value = false;
        }
    }
}

let timer: ReturnType<typeof setTimeout> | undefined;

watch(query, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void look(), 180);
});

async function focused(): Promise<void> {
    open.value = true;
    if (found.value.length === 0) {
        await look();
    }
}

function add(contact: Contact): void {
    emit("add", inviteeOf(contact));
    query.value = "";
    found.value = [];
    void nextTick(() => box.value?.querySelector("input")?.focus());
}

function onKey(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        const count = rows.value.length;
        highlighted.value = count === 0 ? 0 : (highlighted.value + step + count) % count;
        return;
    }
    if (event.key === "Enter") {
        event.preventDefault();
        const contact = rows.value[highlighted.value] ?? rows.value[0];
        if (contact) {
            add(contact);
        }
        return;
    }
    if (event.key === "Escape" && open.value) {
        event.stopPropagation();
        open.value = false;
    }
}

/** The words on a row: the channel first, because that is the question this field exists to answer. */
function how(invitee: Invitee): string {
    return invitee.channel === "chat" ? "Chat" : "Mail";
}

/** The address as it is written on that channel — a handle wears its `@`. */
function written(invitee: Invitee): string {
    return invitee.channel === "chat" ? `@${invitee.address}` : invitee.address;
}

function status(invitee: Invitee): string {
    if (invitee.error) {
        return invitee.error;
    }
    return invitee.sentAt ? `Invited ${sentLabel(invitee.sentAt, locale)}` : "Not invited yet";
}
</script>

<template>
    <div ref="box" class="flex flex-col gap-1.5">
        <ul v-if="invitees.length > 0" class="flex list-none flex-col gap-1 p-0">
            <li
                v-for="invitee in invitees"
                :key="inviteeKey(invitee)"
                class="flex items-center gap-2 rounded-md border border-border px-2 py-1"
                data-slot="event-invitee"
                :data-channel="invitee.channel"
            >
                <span
                    class="shrink-0 rounded-sm bg-secondary px-1.5 py-0.5 text-[0.6875rem] font-medium text-secondary-foreground"
                    :data-tip="
                        invitee.channel === 'chat'
                            ? 'A message on the chat server'
                            : 'A mail with the invitation attached'
                    "
                    >{{ how(invitee) }}</span
                >
                <!-- The address is the second line only when it is not already the first: a typed
                     address is its own name, and printing it twice reads as a rendering mistake. -->
                <span class="flex min-w-0 flex-col leading-tight">
                    <span class="truncate text-[0.8125rem]">{{ invitee.name }}</span>
                    <span
                        v-if="invitee.name !== written(invitee)"
                        class="truncate text-[0.6875rem] text-muted-foreground"
                    >
                        {{ written(invitee) }}
                    </span>
                </span>
                <span
                    class="ml-auto shrink-0 text-[0.6875rem]"
                    :class="invitee.error ? 'text-destructive' : 'text-muted-foreground'"
                    >{{ status(invitee) }}</span
                >
                <button
                    v-if="editable"
                    type="button"
                    class="shrink-0 cursor-pointer rounded-md border-0 bg-transparent px-1 text-muted-foreground hover:text-foreground"
                    :aria-label="`Take ${invitee.name} off the list`"
                    data-tip="Take off the list"
                    data-testid="invitee-remove"
                    @click="emit('remove', invitee)"
                >
                    ×
                </button>
            </li>
        </ul>

        <div v-if="editable" class="relative">
            <Input
                v-model="query"
                type="text"
                autocomplete="off"
                aria-label="Invite somebody"
                placeholder="A name, an address, or @handle"
                data-testid="invitee-input"
                @focus="focused"
                @blur="open = false"
                @keydown="onKey"
            />

            <div
                v-if="open && (rows.length > 0 || query.length > 0)"
                class="absolute z-50 mt-1 w-full rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-[0_8px_24px_rgb(0_0_0/12%)]"
                role="listbox"
                aria-label="People"
                data-slot="invitee-suggestions"
            >
                <ScrollArea class="[&>[data-slot=scroll-area-viewport]]:max-h-56">
                    <button
                        v-for="(contact, index) in rows"
                        :key="`${contact.channel}:${contact.address}`"
                        type="button"
                        role="option"
                        class="flex w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1 text-left text-[0.8125rem] hover:bg-accent hover:text-accent-foreground"
                        :class="index === highlighted && 'bg-accent text-accent-foreground'"
                        :aria-selected="index === highlighted"
                        data-testid="invitee-option"
                        @mousedown.prevent
                        @click="add(contact)"
                    >
                        <span
                            class="shrink-0 rounded-sm bg-secondary px-1.5 py-0.5 text-[0.6875rem] text-secondary-foreground"
                            >{{ contact.channel === "chat" ? "Chat" : "Mail" }}</span
                        >
                        <span class="flex min-w-0 flex-col leading-tight">
                            <span class="truncate">{{ contact.name }}</span>
                            <span class="truncate text-[0.6875rem] text-muted-foreground">{{
                                contact.detail || contact.address
                            }}</span>
                        </span>
                        <!-- Said out loud, because adding somebody nobody has met is the case people
                             expect to be impossible. -->
                        <span v-if="typed && contact === typed" class="ml-auto shrink-0 text-[0.6875rem] text-primary"
                            >Add this one</span
                        >
                    </button>
                    <p v-if="rows.length === 0" class="px-2 py-1 text-[0.75rem] text-muted-foreground">
                        {{
                            searching
                                ? "Looking…"
                                : providers === 0
                                  ? "Nothing here knows any people yet — add a mail account or a chat server."
                                  : "Nobody by that name. A full mail address or @handle can be added as it is."
                        }}
                    </p>
                </ScrollArea>
            </div>
        </div>

        <div v-if="invitees.length > 0 && editable" class="flex items-center gap-2">
            <Button
                size="sm"
                type="button"
                :disabled="sending || pending.length === 0"
                data-testid="invitee-send"
                @click="emit('send')"
            >
                {{ sending ? "Sending…" : pending.length === 0 ? "Everybody has been invited" : sendLabel }}
            </Button>
        </div>
    </div>
</template>
