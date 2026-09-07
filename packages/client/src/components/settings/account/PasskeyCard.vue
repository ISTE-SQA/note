<script setup lang="ts">
import { RelativeTime } from "@note/ui/time";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Skeleton } from "@note/ui/skeleton";
import { logger } from "@/lib/logger";
import { enrolPasskey, passkeyAvailability, passkeyErrorMessage, suggestedPasskeyLabel } from "@/lib/passkeys";
import { api } from "@/state/auth";
import type { Passkey } from "@note/protocol";
import { KeyRound } from "@lucide/vue";
import { onMounted, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * Passkeys (ADR 0068): the keys this account can sign in with, and a way to add one.
 *
 * The panel is drawn whether or not passkeys can be used here, and says which it is. A card that
 * simply vanishes in the desktop app would read as a missing feature; a sentence explaining that this
 * client cannot offer a prompt reads as what it is. Existing keys are still listed there — they work,
 * in a browser, and being able to see and remove them from any client is the point of a list.
 */

const passkeys = ref<Passkey[]>([]);
const loading = ref(true);
const availability = ref<{ available: boolean; reason: string }>({ available: false, reason: "" });
const adding = ref(false);
const label = ref("");
/** Bought with the challenge: a session alone may not add a credential that outlives it (audit M4). */
const password = ref("");
const naming = ref(false);
const busy = ref<string | undefined>(undefined);
/** The passkey whose label is being edited, and the text so far. */
const renaming = ref<{ id: string; label: string } | undefined>(undefined);

onMounted(async () => {
    try {
        availability.value = await passkeyAvailability();
        passkeys.value = await api.listPasskeys();
    } catch (caught) {
        logger.warn("could not load passkeys", caught);
    } finally {
        loading.value = false;
    }
});

function startAdding(): void {
    label.value = suggestedPasskeyLabel();
    password.value = "";
    naming.value = true;
}

/**
 * The prompt has to be opened by the click that asked for it: browsers require a user gesture, and an
 * `await` before `startRegistration` spends it. The challenge is fetched inside `enrolPasskey`, which
 * is one network round trip — Chrome and Safari both still count the gesture across it, and this is
 * the shape every WebAuthn example uses for that reason.
 */
async function add(): Promise<void> {
    if (adding.value) {
        return;
    }
    adding.value = true;
    try {
        const created = await enrolPasskey(label.value, password.value);
        passkeys.value = [...passkeys.value, created];
        naming.value = false;
        password.value = "";
        toast.success(`Added ${created.label}`);
    } catch (caught) {
        const message = passkeyErrorMessage(caught);
        if (message) {
            logger.warn("could not add a passkey", caught);
            toast.error("Could not add that passkey", { description: message });
        }
    } finally {
        adding.value = false;
    }
}

async function commitRename(): Promise<void> {
    const editing = renaming.value;
    if (!editing || editing.label.trim() === "") {
        renaming.value = undefined;
        return;
    }
    busy.value = editing.id;
    try {
        const updated = await api.renamePasskey(editing.id, editing.label);
        passkeys.value = passkeys.value.map((row) => (row.id === updated.id ? updated : row));
    } catch (caught) {
        logger.warn("could not rename a passkey", caught);
        toast.error("Could not rename it", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = undefined;
        renaming.value = undefined;
    }
}

async function remove(passkey: Passkey): Promise<void> {
    busy.value = passkey.id;
    try {
        await api.removePasskey(passkey.id);
        passkeys.value = passkeys.value.filter((row) => row.id !== passkey.id);
        toast.success(`Removed ${passkey.label}`);
    } catch (caught) {
        logger.warn("could not remove a passkey", caught);
        toast.error("Could not remove it", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = undefined;
    }
}
</script>

<template>
    <section class="flex flex-col gap-3 rounded-lg border p-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
                <h3 class="text-sm font-medium">Passkeys</h3>
                <p class="text-sm text-muted-foreground">
                    Sign in with the fingerprint, face or PIN this device already uses. A passkey is bound to this
                    address, so it cannot be handed to a page pretending to be it — which is the part a password and a
                    code cannot do.
                </p>
            </div>
            <Button
                v-if="availability.available && !naming"
                size="sm"
                :disabled="adding"
                data-testid="passkey-add"
                @click="startAdding"
            >
                Add a passkey
            </Button>
        </div>

        <p
            v-if="!loading && !availability.available"
            class="rounded-md border border-dashed p-3 text-sm text-muted-foreground"
        >
            {{ availability.reason }}
        </p>

        <form v-if="naming" class="flex flex-col gap-2" @submit.prevent="add">
            <Label for="passkey-label">What should this one be called?</Label>
            <Input id="passkey-label" v-model="label" class="max-w-xs" :disabled="adding" />
            <Label for="passkey-password">Confirm your password to add it</Label>
            <div class="flex flex-wrap gap-2">
                <Input
                    id="passkey-password"
                    v-model="password"
                    class="max-w-xs"
                    type="password"
                    autocomplete="current-password"
                    :disabled="adding"
                />
                <Button type="submit" size="sm" :disabled="adding || password === ''" data-testid="passkey-create">
                    Continue
                </Button>
                <Button type="button" size="sm" variant="ghost" :disabled="adding" @click="naming = false">
                    Cancel
                </Button>
            </div>
            <p class="text-xs text-muted-foreground">
                A passkey signs in on its own, so adding one is asked for like a password change. Your authenticator
                will ask for confirmation next.
            </p>
        </form>

        <Skeleton v-if="loading" class="h-12 w-full" />

        <p v-else-if="passkeys.length === 0" class="text-sm text-muted-foreground">No passkeys on this account yet.</p>

        <ul v-else class="flex flex-col gap-2" data-testid="passkey-list">
            <li
                v-for="passkey in passkeys"
                :key="passkey.id"
                class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm"
            >
                <KeyRound class="size-4 shrink-0 text-muted-foreground" />

                <Input
                    v-if="renaming?.id === passkey.id"
                    v-model="renaming.label"
                    class="h-7 max-w-[14rem]"
                    :disabled="busy === passkey.id"
                    @keydown.enter.prevent="commitRename"
                    @keydown.escape.prevent="renaming = undefined"
                    @blur="commitRename"
                />
                <button
                    v-else
                    type="button"
                    class="rounded font-medium hover:underline"
                    :title="'Rename ' + passkey.label"
                    @click="renaming = { id: passkey.id, label: passkey.label }"
                >
                    {{ passkey.label }}
                </button>

                <!-- Worth saying: one of these dies with the device it is on and the other does not. -->
                <span class="text-xs text-muted-foreground">
                    {{ passkey.deviceType === "multiDevice" ? "synced" : "this device only" }}
                </span>

                <span class="ml-auto text-xs text-muted-foreground">
                    <template v-if="passkey.lastUsedAt">used <RelativeTime :value="passkey.lastUsedAt" /></template>
                    <template v-else>never used</template>
                </span>

                <Button size="sm" variant="ghost" :disabled="busy === passkey.id" @click="remove(passkey)">
                    Remove
                </Button>
            </li>
        </ul>
    </section>
</template>
