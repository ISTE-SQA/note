<script setup lang="ts">
import ComingLater from "@/components/settings/ComingLater.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import type { Invite, UserRole } from "@note/protocol";
import { onMounted, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * Instance administration. Accounts are invite-only (D15), so the invite list is the whole of user
 * management that exists today — there is no signup to moderate and no user table to edit yet.
 */
const invites = ref<Invite[]>([]);
const loading = ref(false);
const error = ref<string | undefined>(undefined);

const email = ref("");
const role = ref<UserRole>("member");
const creating = ref(false);
/** The redeem link of the invite just created. Shown once: the token is never stored in plaintext. */
const issued = ref<{ email: string; link: string } | undefined>(undefined);

onMounted(load);

async function load(): Promise<void> {
    loading.value = true;
    try {
        invites.value = await api.listInvites();
        error.value = undefined;
    } catch (caught) {
        logger.warn("could not list invites", caught);
        error.value = caught instanceof Error ? caught.message : String(caught);
    } finally {
        loading.value = false;
    }
}

async function create(): Promise<void> {
    const address = email.value.trim();
    if (!address) {
        return;
    }
    creating.value = true;
    try {
        const invite = await api.createInvite({ email: address, role: role.value, ttlHours: 72 });
        email.value = "";
        issued.value = invite.token
            ? { email: invite.email, link: new URL(`/invite/${invite.token}`, window.location.origin).toString() }
            : undefined;
        await load();
        toast.success(`Invited ${invite.email}`);
    } catch (caught) {
        logger.warn("could not create an invite", caught);
        toast.error("Could not create that invite", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        creating.value = false;
    }
}

/** The select speaks reka's `AcceptableValue`; the request speaks `UserRole`. This is the join. */
function setRole(value: unknown): void {
    role.value = value === "admin" ? "admin" : "member";
}

function status(invite: Invite): string {
    if (invite.redeemedAt) {
        return "redeemed";
    }
    return Date.parse(invite.expiresAt) < Date.now() ? "expired" : "pending";
}

function formatDate(value: string): string {
    return new Date(value).toLocaleString();
}
</script>

<template>
    <div class="flex flex-col gap-6">
        <section class="flex flex-col gap-2">
            <Label for="invite-email">Invite someone</Label>
            <div class="flex flex-wrap gap-2">
                <Input
                    id="invite-email"
                    v-model="email"
                    class="max-w-xs"
                    type="email"
                    placeholder="person@example.org"
                    :disabled="creating"
                    @keydown.enter.prevent="create"
                />
                <Select :model-value="role" @update:model-value="setRole($event)">
                    <SelectTrigger aria-label="Invite role" class="w-36">
                        <SelectValue placeholder="Role" />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="member">Member</SelectItem>
                        <SelectItem value="admin">Administrator</SelectItem>
                    </SelectContent>
                </Select>
                <Button size="sm" :disabled="creating || email.trim() === ''" @click="create">Create invite</Button>
            </div>

            <!-- The token is hashed server-side, so this is the only moment the link exists anywhere. -->
            <div v-if="issued" class="rounded-md border border-dashed p-3 text-xs">
                <p class="font-medium">Send this link to {{ issued.email }} — it is shown only once.</p>
                <code class="mt-1 block break-all text-muted-foreground">{{ issued.link }}</code>
            </div>
        </section>

        <section class="flex flex-col gap-2">
            <h3 class="text-sm font-medium">Invites</h3>
            <p v-if="error" class="text-sm text-destructive">{{ error }}</p>

            <Skeleton v-if="loading && invites.length === 0" class="h-16 w-full" />

            <p v-else-if="invites.length === 0" class="text-sm text-muted-foreground">No invites yet.</p>

            <ul v-else class="flex flex-col gap-2">
                <li
                    v-for="invite in invites"
                    :key="invite.id"
                    class="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm"
                >
                    <span class="font-medium">{{ invite.email }}</span>
                    <span class="text-xs text-muted-foreground">{{ invite.role }}</span>
                    <span class="text-xs text-muted-foreground">{{ status(invite) }}</span>
                    <span class="ml-auto text-xs text-muted-foreground">
                        expires {{ formatDate(invite.expiresAt) }}
                    </span>
                </li>
            </ul>
        </section>

        <ComingLater :milestone="5">Managing existing users and instance-wide settings</ComingLater>
    </div>
</template>
