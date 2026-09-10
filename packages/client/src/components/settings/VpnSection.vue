<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { describeVpn, loadVpn, setVpn, vpnBusy, vpnState, watchVpn, type VpnMode } from "@/lib/vpn";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

/**
 * The university VPN (ADR 0048).
 *
 * A section that should not have to exist, and is written as though it will one day be deleted: it
 * is one pane, one library module and one helper program, and nothing else in the shell knows about
 * it. When the server is reachable without a tunnel, all three go.
 *
 * Only the app's own traffic to the server goes through it — this machine's other programs, and its
 * routing table, are untouched — which is why it is safe to leave on "automatically".
 */

const gateway = ref("");
const group = ref("");
const username = ref("");
const password = ref("");
const failure = ref<string | undefined>(undefined);

let stopWatching: (() => void) | undefined;
onUnmounted(() => stopWatching?.());

onMounted(async () => {
    await loadVpn();
    stopWatching = watchVpn();
});

// Filled from the app, but not while somebody is typing over them: the tunnel reports its state
// every few seconds and a field that rewrites itself underneath a cursor is unusable.
watch(
    vpnState,
    (state) => {
        if (state && document.activeElement?.tagName !== "INPUT") {
            gateway.value = state.gateway;
            group.value = state.group;
            username.value = state.username;
        }
    },
    { immediate: true }
);

const mode = computed<VpnMode>(() => vpnState.value?.mode ?? "off");
const status = computed(() => describeVpn(vpnState.value));
const connected = computed(() => vpnState.value?.state === "up");

const options = [
    {
        mode: "off" as const,
        title: "Off",
        detail: "The server is reached directly. Choose this on the university network, or with a VPN of your own."
    },
    {
        mode: "auto" as const,
        title: "When it is needed",
        detail: "Tries the server first and connects only when it cannot be reached — so it is on at home and off on campus."
    },
    {
        mode: "always" as const,
        title: "Always",
        detail: "Connects at startup and stays connected."
    }
];

async function choose(next: VpnMode): Promise<void> {
    failure.value = await setVpn({ mode: next });
}

async function save(): Promise<void> {
    failure.value = await setVpn({
        gateway: gateway.value,
        group: group.value,
        username: username.value,
        // An empty box means "leave the stored one alone", which is what lets somebody correct their
        // username without typing their password again.
        ...(password.value !== "" && { password: password.value })
    });
    password.value = "";
}

async function forget(): Promise<void> {
    password.value = "";
    failure.value = await setVpn({ password: null, mode: "off" });
}
</script>

<template>
    <div class="flex flex-col gap-6">
        <div>
            <h2 class="text-lg font-semibold">University VPN</h2>
            <p class="text-sm text-muted-foreground">
                For a server that only exists inside the university network. Only this app's traffic to the server goes
                through it — nothing else on this computer is affected.
            </p>
        </div>

        <p v-if="vpnState && !vpnState.keyring" class="text-sm text-destructive">
            This system offers no keyring to hold the password, so it cannot be saved here.
        </p>

        <div class="flex flex-col gap-2">
            <button
                v-for="option in options"
                :key="option.mode"
                type="button"
                class="flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors hover:bg-accent/50"
                :class="mode === option.mode && 'border-brand bg-accent/40'"
                :disabled="vpnBusy"
                :data-testid="`vpn-${option.mode}`"
                :data-selected="mode === option.mode || undefined"
                @click="choose(option.mode)"
            >
                <span class="text-sm font-medium">{{ option.title }}</span>
                <span class="text-xs text-muted-foreground">{{ option.detail }}</span>
            </button>
        </div>

        <div class="flex flex-col gap-3">
            <div class="flex flex-col gap-1.5">
                <Label for="vpn-gateway">Gateway</Label>
                <Input id="vpn-gateway" v-model="gateway" autocomplete="off" data-testid="vpn-gateway" />
            </div>
            <div class="flex flex-col gap-1.5">
                <Label for="vpn-username">Username</Label>
                <Input
                    id="vpn-username"
                    v-model="username"
                    autocomplete="off"
                    placeholder="ac000000@uni-stuttgart.de"
                    data-testid="vpn-username"
                />
            </div>
            <div class="flex flex-col gap-1.5">
                <Label for="vpn-password">Password</Label>
                <Input
                    id="vpn-password"
                    v-model="password"
                    type="password"
                    autocomplete="off"
                    :placeholder="vpnState?.credentialled ? 'Saved — leave blank to keep it' : ''"
                    data-testid="vpn-password"
                />
                <p class="text-xs text-muted-foreground">
                    Kept in this computer's keyring, encrypted by the operating system, and never sent anywhere but the
                    gateway.
                </p>
            </div>
            <div class="flex items-center gap-2">
                <Button :disabled="vpnBusy" data-testid="vpn-save" @click="save">Save</Button>
                <Button
                    v-if="vpnState?.credentialled"
                    variant="ghost"
                    :disabled="vpnBusy"
                    data-testid="vpn-forget"
                    @click="forget"
                >
                    Forget password
                </Button>
            </div>
        </div>

        <p class="text-sm" :class="connected ? 'text-muted-foreground' : 'text-destructive'" data-testid="vpn-status">
            {{ status }}
        </p>

        <p v-if="failure" class="select-text text-sm text-destructive">{{ failure }}</p>
    </div>
</template>
