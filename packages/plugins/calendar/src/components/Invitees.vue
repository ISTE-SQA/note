<script setup lang="ts">
import { X } from "@lucide/vue";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { ScrollArea } from "@note/ui/scroll-area";
import { inviteeOf, searchContacts, sentLabel, typedContact } from "../lib/invitations";
import { Popover, PopoverAnchor, PopoverContent } from "@note/ui/popover";
import { inviteeKey, type Invitee } from "../lib/model";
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
/**
 * `withDefaults`, and not because a default is convenient: Vue casts an **absent boolean prop to
 * `false`**, so an optional `canSend` was `false` in the event view — which does not pass it — and the
 * send button disappeared from the one place it belongs.
 */
const props = withDefaults(
    defineProps<{
        ctx: ContainerContext;
        invitees: Invitee[];
        editable: boolean;
        /** True while invitations are going out, so the whole field can go quiet. */
        sending?: boolean;
        /**
         * Whether to offer the send button at all.
         *
         * Off in the quick-create popup, where **Save is the send** — it says "Save & invite 2" and
         * `CalendarView.create` sends the moment the container exists. A second button there would be
         * a card with two ways out where the innocuous-looking one is the one that mails people.
         */
        canSend?: boolean;
    }>(),
    { sending: false, canSend: true }
);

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
const failed = ref<string[]>([]);
const highlighted = ref(0);
const box = ref<HTMLElement>();

/**
 * The suggestions are a popover, so they are not inside the event form.
 *
 * They were `absolute` once, which put them in the form — and the form scrolls, so the list was
 * clipped at the bottom of the pane after two rows. Everybody past the cut was in the DOM and
 * invisible, which is exactly how "I miss the chat people" looks from the outside. The fix after that
 * was `fixed` with a rectangle measured off the field and a `keepOnScreen` clamp; this is the same
 * thing said in one word, and it matches the field's width through reka's own trigger-width property
 * instead of copying the measurement across.
 *
 * The list never takes focus. It is a combobox: the caret stays in the box, the arrow keys move a
 * highlight, and `@mousedown.prevent` on a row is what stops a click there blurring the field.
 */
const listOpen = computed(() => open.value && (rows.value.length > 0 || query.value.length > 0 || searching.value));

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

/**
 * Asks everybody, and draws each plugin's people **as they arrive**.
 *
 * Waiting for all of them means the slowest decides when anything appears, and the slowest here is
 * the chat plugin — it reads a container per person. Worse, a provider that fails would take its
 * people away silently; now it is named under the list instead.
 */
async function look(): Promise<void> {
    const mine = ++sequence;
    searching.value = true;
    found.value = [];
    failed.value = [];
    try {
        await searchContacts(props.ctx, query.value.trim(), {
            onAnswer: (contacts) => {
                // A slower earlier search must not overwrite a faster later one.
                if (mine !== sequence) {
                    return;
                }
                found.value = merge(found.value, contacts);
                highlighted.value = Math.min(highlighted.value, Math.max(rows.value.length - 1, 0));
            },
            onFailure: (providerId) => {
                if (mine === sequence) {
                    failed.value = [...failed.value, providerId];
                }
            },
            onProviders: (count) => {
                if (mine === sequence) {
                    providers.value = count;
                }
            }
        });
    } finally {
        if (mine === sequence) {
            searching.value = false;
        }
    }
}

/**
 * One provider's answers folded into what is already showing, **interleaved** rather than appended.
 *
 * Appending makes the order a load order: whichever plugin registered first fills the top of the list
 * and the other one is below the fold. Alternating means a mailbox with forty correspondents cannot
 * push every colleague on the chat server out of sight.
 */
function merge(current: Contact[], arriving: Contact[]): Contact[] {
    const merged: Contact[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < Math.max(current.length, arriving.length); index++) {
        for (const contact of [current[index], arriving[index]]) {
            const key = contact && `${contact.channel}:${contact.address.toLowerCase()}`;
            if (contact && key && !seen.has(key)) {
                seen.add(key);
                merged.push(contact);
            }
        }
    }
    return merged;
}

let timer: ReturnType<typeof setTimeout> | undefined;

watch(query, () => {
    if (clearing) {
        clearing = false;
        return;
    }
    // Typing is asking again, so the list comes back on its own after an `add` closed it.
    open.value = true;
    clearTimeout(timer);
    timer = setTimeout(() => void look(), 180);
});

async function focused(): Promise<void> {
    open.value = true;
    if (found.value.length === 0) {
        await look();
    }
}

/**
 * Somebody chosen. The list closes rather than staying up over whatever is under the field — in the
 * quick-create popup that is the Save button, and a suggestion card sitting on top of it is a form
 * that cannot be finished. Focus stays in the box and typing opens it again, which is what looking
 * for the *next* person does anyway.
 */
let clearing = false;

function add(contact: Contact): void {
    emit("add", inviteeOf(contact));
    // Emptying the box is an edit like any other as far as the watcher is concerned, and it would
    // reopen the list this is closing. The flag is what tells the two apart.
    clearing = true;
    query.value = "";
    found.value = [];
    open.value = false;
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
        // And no further: the quick-create popup saves on Enter, and choosing somebody from this list
        // must not also file the appointment.
        event.stopPropagation();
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
    // What they said, when they have said anything (ADR 0071). It outranks "invited at 09:12",
    // because once somebody has answered, *when they were asked* is no longer the interesting half.
    if (invitee.partstat && invitee.partstat !== "NEEDS-ACTION") {
        const said = { ACCEPTED: "Accepted", DECLINED: "Declined", TENTATIVE: "Maybe" }[invitee.partstat];
        return invitee.answeredAt ? `${said} ${sentLabel(invitee.answeredAt, locale)}` : said;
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
                <!-- Once it has gone, the status **is** the message: pressing it opens the mail or
                     the chat message that was sent, so a row is a thing that happened rather than a
                     claim that it did. A plain span while there is nothing to open — a button that
                     goes nowhere is worse than a sentence. -->
                <button
                    v-if="invitee.messageId && !invitee.error"
                    type="button"
                    class="ml-auto shrink-0 cursor-pointer rounded-sm border-0 bg-transparent px-1 text-[0.6875rem] text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground"
                    :data-tip="invitee.channel === 'chat' ? 'Open the message' : 'Open the mail'"
                    data-testid="invitee-sent"
                    @click="ctx.ui.open(invitee.messageId!)"
                >
                    {{ status(invitee) }}
                </button>
                <span
                    v-else
                    class="ml-auto shrink-0 text-[0.6875rem]"
                    :class="invitee.error ? 'text-destructive' : 'text-muted-foreground'"
                    >{{ status(invitee) }}</span
                >
                <!-- The shell's dismiss button, exactly: `ghost` at `icon-xs` with lucide's `X`. It
                     was a `×` character in a hand-styled `<button>`, which has no hover fill, no focus
                     ring and no fixed box — the glyph moved as the row's text did. -->
                <Button
                    v-if="editable"
                    variant="ghost"
                    size="icon-xs"
                    type="button"
                    class="shrink-0 text-muted-foreground hover:text-foreground"
                    :aria-label="`Take ${invitee.name} off the list`"
                    data-tip="Take off the list"
                    data-testid="invitee-remove"
                    @click="emit('remove', invitee)"
                >
                    <X />
                </Button>
            </li>
        </ul>

        <Popover v-if="editable" :open="listOpen" @update:open="(value: boolean) => !value && (open = false)">
            <PopoverAnchor as-child>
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
            </PopoverAnchor>

            <PopoverContent
                class="w-(--reka-popover-trigger-width) rounded-lg p-1 shadow-[0_8px_24px_rgb(0_0_0/12%)]"
                align="start"
                data-slot="invitee-suggestions"
                @open-auto-focus.prevent
                @close-auto-focus.prevent
            >
                <ScrollArea class="[&>[data-slot=scroll-area-viewport]]:max-h-56">
                    <div role="listbox" aria-label="People">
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
                            <span
                                v-if="typed && contact === typed"
                                class="ml-auto shrink-0 text-[0.6875rem] text-primary"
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
                        <!-- A plugin that could not be asked is said out loud. Silently returning fewer
                         people reads as "you do not know anybody there", which is a different fact. -->
                        <p v-if="failed.length > 0" class="px-2 py-1 text-[0.6875rem] text-destructive">
                            {{ failed.length }} of {{ providers }} could not be asked just now.
                        </p>
                    </div>
                </ScrollArea>
            </PopoverContent>
        </Popover>

        <div v-if="invitees.length > 0 && editable && canSend" class="flex items-center gap-2">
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
