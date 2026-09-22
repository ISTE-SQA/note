<script setup lang="ts">
import PasskeyCard from "@/components/settings/account/PasskeyCard.vue";
import PasswordCard from "@/components/settings/account/PasswordCard.vue";
import SessionsCard from "@/components/settings/account/SessionsCard.vue";
import TwoFactorCard from "@/components/settings/account/TwoFactorCard.vue";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { connection } from "@/lib/connection";
import { logger } from "@/lib/logger";
import { currentUser, logout, updateProfile } from "@/state/auth";
import { settingsOpen } from "@/state/settings";
import { computed, nextTick, ref, useTemplateRef } from "vue";
import { toast } from "vue-sonner";
import { useRouter } from "vue-router";

/**
 * Who you are signed in as, what you sign in *with*, and the way out (Note.md §6.4).
 *
 * The four cards below were "Milestone 5" stubs for long enough that the label had stopped being
 * true; they are the credentials half of this dialog, closed in M13. The facts stay at the top —
 * they are read far more often than any of the controls are used — and each way in gets a card of
 * its own, because they are independent: an account can have a password and no second factor, a
 * passkey and a password, or in time a passkey and nothing else.
 *
 * The account used to be its own tile in the rail with a menu hanging off it. It is here now, because
 * everything that menu offered was a setting: what your account says, how the session is doing, and
 * signing out. Two doors to the same handful of facts is one door too many, and the one that survives
 * is the one that already held the rest of the preferences.
 */
const router = useRouter();

const connectionLabel = computed(() => {
    switch (connection.state.value) {
        case "open":
            return "Connected";
        case "connecting":
            return "Connecting…";
        case "reconnecting":
            return "Reconnecting…";
        case "closed":
            return "Offline";
        default:
            return "Idle";
    }
});

const connectionDot = computed(() => {
    switch (connection.state.value) {
        case "open":
            return "bg-emerald-500";
        case "connecting":
        case "reconnecting":
            return "bg-amber-500 animate-pulse";
        default:
            return "bg-muted-foreground/50";
    }
});

/**
 * Renaming yourself, in place: the name turns into a box, Enter keeps it and Escape puts it back.
 *
 * Escape stops here, because the dialog around this closes on it too, and throwing away a rename is
 * not the same wish as leaving settings.
 */
const renaming = ref(false);
const draftName = ref("");
const savingName = ref(false);
const nameBox = useTemplateRef<HTMLElement>("nameBox");
const nameRow = useTemplateRef<HTMLElement>("nameRow");
const nameValid = computed(() => draftName.value.trim().length > 0 && draftName.value.trim().length <= 200);

async function startRename(): Promise<void> {
    draftName.value = currentUser.value?.displayName ?? "";
    renaming.value = true;
    await nextTick();
    const input = nameBox.value?.querySelector("input");
    input?.focus();
    input?.select();
}

/** Back to the name, with the keyboard on the button that opened the box rather than on the dialog. */
async function stopRename(): Promise<void> {
    renaming.value = false;
    await nextTick();
    nameRow.value?.querySelector<HTMLElement>("[data-testid=account-rename]")?.focus();
}

async function saveName(): Promise<void> {
    const name = draftName.value.trim();
    if (!nameValid.value || savingName.value) {
        return;
    }
    if (name === currentUser.value?.displayName) {
        void stopRename();
        return;
    }
    savingName.value = true;
    try {
        await updateProfile({ displayName: name });
        void stopRename();
    } catch (error) {
        logger.warn("could not rename the account", error);
        toast.error("Could not change your name", {
            description: error instanceof Error ? error.message : undefined
        });
    } finally {
        savingName.value = false;
    }
}

function nameKey(event: KeyboardEvent): void {
    if (event.key === "Enter") {
        event.preventDefault();
        void saveName();
    } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void stopRename();
    }
}

async function signOut(): Promise<void> {
    // Closed before the request rather than after it: the socket authenticates with the token that is
    // about to stop existing, and a reconnect loop against a dead session is a nasty way to log out.
    connection.close();
    // The dialog is a modal over the shell, and the shell is what we are leaving. Closing it here
    // rather than letting the route change do it keeps the login view from appearing behind an
    // overlay that belongs to a screen nobody can see any more.
    settingsOpen.value = false;
    await logout();
    await router.replace({ name: "login" });
}
</script>

<template>
    <div v-if="currentUser" class="flex flex-col gap-6">
        <!-- The name is yours to change: it is what other people see beside a share and on a presence
             dot, and nobody signs in with it. The address stays read-only — it *is* how you sign in,
             and changing one without re-verifying it is how an account is taken over politely. That
             needs mail on the signup path, which an invite-only instance does not have yet. -->
        <section class="grid gap-4 sm:grid-cols-[8rem_1fr] sm:items-center">
            <Label for="account-name">Name</Label>
            <div v-if="renaming" ref="nameBox" class="flex items-center gap-2">
                <Input
                    id="account-name"
                    v-model="draftName"
                    class="h-8 max-w-72"
                    maxlength="200"
                    autocomplete="name"
                    :disabled="savingName"
                    data-testid="account-name-input"
                    @keydown="nameKey"
                />
                <Button size="sm" :disabled="!nameValid || savingName" @click="saveName">Save</Button>
                <Button size="sm" variant="ghost" :disabled="savingName" @click="stopRename">Cancel</Button>
            </div>
            <div v-else ref="nameRow" class="flex items-center gap-2">
                <p class="select-text text-sm" data-testid="shell-user">{{ currentUser.displayName }}</p>
                <Button size="sm" variant="ghost" data-testid="account-rename" @click="startRename">Rename</Button>
            </div>

            <Label>Email</Label>
            <p class="select-text text-sm">{{ currentUser.email }}</p>

            <Label>Role</Label>
            <p class="text-sm capitalize">{{ currentUser.role }}</p>

            <!-- A fact about this session rather than about the account, and this is the only place
                 that is about the session at all. -->
            <Label>Connection</Label>
            <p class="flex items-center gap-2 text-sm" :data-connection="connection.state.value">
                <span class="size-2 rounded-full" :class="connectionDot" />
                {{ connectionLabel }}
            </p>
        </section>

        <PasswordCard />
        <PasskeyCard />
        <TwoFactorCard />
        <SessionsCard />

        <section class="flex items-center justify-between gap-4 rounded-lg border p-4">
            <div>
                <p class="text-sm font-medium">Sign out</p>
                <p class="text-sm text-muted-foreground">Ends this session on this device.</p>
            </div>
            <Button variant="outline" data-testid="shell-sign-out" @click="signOut">Sign out</Button>
        </section>
    </div>
</template>
