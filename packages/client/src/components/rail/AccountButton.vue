<script setup lang="ts">
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { connection } from "@/lib/connection";
import { currentUser, logout } from "@/state/auth";
import { openSettings } from "@/state/settings";
import { UserRound } from "@lucide/vue";
import { computed } from "vue";
import { useRouter } from "vue-router";

/**
 * Who you are signed in as, and the way out — the rail's bottom tile (Note.md §6.1).
 *
 * It replaces a header that spent a full row of the window saying a name nobody needed to read
 * twice. What used to be next to it moved by the same argument: the theme is a preference and lives
 * in settings, and the connection state is a fact about this session, so it is stated here where the
 * session itself is — inside the menu, not on the tile. The tile is a plain icon: an avatar drawn
 * from someone's initials is a decoration that has to be looked at every time to learn nothing.
 *
 * A menu rather than a dialog: the two things it offers are one click each, and an account dialog
 * that exists to hold two menu items is a dialog that exists to hold a dialog.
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
    await logout();
    await router.replace({ name: "login" });
}
</script>

<template>
    <DropdownMenu>
        <!-- Deliberately no tooltip: a `DropdownMenuTrigger as-child` wrapped around a
             `TooltipTrigger as-child` leaves the menu without a usable anchor and it opens
             off-screen. The title attribute carries the same text without the collision. -->
        <DropdownMenuTrigger as-child>
            <button
                type="button"
                class="flex size-10 shrink-0 items-center justify-center rounded-lg text-foreground/70 transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                :aria-label="`Account — ${currentUser?.displayName ?? 'signed in'}`"
                :title="currentUser?.displayName ?? 'Account'"
                data-testid="rail-account"
                :data-connection="connection.state.value"
            >
                <UserRound class="size-5" />
            </button>
        </DropdownMenuTrigger>

        <DropdownMenuContent side="right" align="end" class="w-60">
            <div class="px-2 py-1.5">
                <p class="truncate text-sm font-medium" data-testid="shell-user">
                    {{ currentUser?.displayName }}
                </p>
                <p class="truncate text-xs text-muted-foreground">{{ currentUser?.email }}</p>
                <p class="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <span class="size-2 rounded-full" :class="connectionDot" />
                    {{ connectionLabel }}
                </p>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem @select="openSettings('account')">Account settings</DropdownMenuItem>
            <DropdownMenuItem @select="openSettings('general')">Appearance</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="shell-sign-out" @select="signOut">Sign out</DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
</template>
