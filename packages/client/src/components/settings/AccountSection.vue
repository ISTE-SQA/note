<script setup lang="ts">
import PasskeyCard from "@/components/settings/account/PasskeyCard.vue";
import PasswordCard from "@/components/settings/account/PasswordCard.vue";
import SessionsCard from "@/components/settings/account/SessionsCard.vue";
import TwoFactorCard from "@/components/settings/account/TwoFactorCard.vue";
import { Button } from "@note/ui/button";
import { Label } from "@note/ui/label";
import { connection } from "@/lib/connection";
import { currentUser, logout } from "@/state/auth";
import { settingsOpen } from "@/state/settings";
import { computed } from "vue";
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
        <!-- Read-only on purpose. A password, a passkey and a second factor are all things a person
             can prove they hold; a display name and an email address are not, and changing an address
             without re-verifying it is how an account is taken over politely. That needs mail on the
             signup path, which an invite-only instance does not have yet. -->
        <section class="grid gap-4 sm:grid-cols-[8rem_1fr] sm:items-center">
            <Label>Name</Label>
            <p class="select-text text-sm" data-testid="shell-user">{{ currentUser.displayName }}</p>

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
