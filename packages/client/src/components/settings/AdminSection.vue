<script setup lang="ts">
import { RelativeTime } from "@note/ui/time";
import ComingLater from "@/components/settings/ComingLater.vue";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@note/ui/select";
import { Skeleton } from "@note/ui/skeleton";
import { Switch } from "@note/ui/switch";
import { logger } from "@/lib/logger";
import { api, currentUser } from "@/state/auth";
import { ensureInstanceSettings, instanceSettings, rememberInstanceSettings } from "@/state/instance";
import type { AdminUser, Invite, UserRole } from "@note/protocol";
import { computed, onMounted, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * Instance administration: who is on this instance, and who has been asked to be.
 *
 * Accounts are invite-only (D15), so those are the two halves — an invitation is a credential good
 * for creating an account, and an account is what it becomes. Both need to be revocable, because
 * approval that cannot be withdrawn is not really a control: somebody leaves, or an account is
 * phished, and the answer cannot be a database session.
 */
const invites = ref<Invite[]>([]);
const accounts = ref<AdminUser[]>([]);
const loading = ref(false);
const error = ref<string | undefined>(undefined);
/** The signed-in administrator, who is not offered controls over their own account. */
const me = computed(() => currentUser.value?.id);
const busy = ref<string | undefined>(undefined);

const email = ref("");
const role = ref<UserRole>("member");
const creating = ref(false);
/** The redeem link of the invite just created. Shown once: the token is never stored in plaintext. */
const issued = ref<{ email: string; link: string } | undefined>(undefined);

/** The instance's own policies (ADR 0065). Loaded with everything else; saved one field at a time. */
const savingSetting = ref<string | undefined>(undefined);
const upstreamSearch = computed(() => instanceSettings.value.upstreamSearch);

onMounted(load);

/**
 * Turning a policy on or off.
 *
 * Optimism would be wrong here: this is a switch about what the whole instance is allowed to do, and
 * a control that shows the new position before the server has agreed is a control that can lie about
 * whether an outbound door is open. So it waits, and the answer it draws is the server's.
 */
async function setUpstreamSearch(next: boolean): Promise<void> {
    savingSetting.value = "upstreamSearch";
    try {
        rememberInstanceSettings(await api.updateInstanceSettings({ upstreamSearch: next }));
        toast.success(next ? "Mirrors may be searched upstream" : "Mirrors are searched here only");
    } catch (caught) {
        logger.warn("could not change the instance settings", caught);
        toast.error("Could not change that setting", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        savingSetting.value = undefined;
    }
}

async function load(): Promise<void> {
    loading.value = true;
    void ensureInstanceSettings();
    try {
        const [invited, existing] = await Promise.all([api.listInvites(), api.listAccounts()]);
        invites.value = invited;
        accounts.value = existing;
        error.value = undefined;
    } catch (caught) {
        logger.warn("could not load the administration lists", caught);
        error.value = caught instanceof Error ? caught.message : String(caught);
    } finally {
        loading.value = false;
    }
}

/** Disables or re-enables an account. Disabling ends its sessions, so it takes effect at once. */
async function setDisabled(account: AdminUser, disabled: boolean): Promise<void> {
    busy.value = account.id;
    try {
        const updated = await api.updateAccount(account.id, { disabled });
        accounts.value = accounts.value.map((row) => (row.id === updated.id ? updated : row));
        toast.success(disabled ? `Disabled ${updated.email}` : `Enabled ${updated.email}`);
    } catch (caught) {
        logger.warn("could not change an account", caught);
        toast.error("Could not change that account", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = undefined;
    }
}

async function setAccountRole(account: AdminUser, value: unknown): Promise<void> {
    const next: UserRole = value === "admin" ? "admin" : "member";
    if (next === account.role) {
        return;
    }
    busy.value = account.id;
    try {
        const updated = await api.updateAccount(account.id, { role: next });
        accounts.value = accounts.value.map((row) => (row.id === updated.id ? updated : row));
        // Worth saying out loud: the role rides inside the access token, so the account is signed out.
        toast.success(`${updated.email} is now ${next === "admin" ? "an administrator" : "a member"}`, {
            description: "They will be signed out and asked to sign in again."
        });
    } catch (caught) {
        logger.warn("could not change a role", caught);
        toast.error("Could not change that role", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = undefined;
    }
}

async function revoke(invite: Invite): Promise<void> {
    busy.value = invite.id;
    try {
        await api.revokeInvite(invite.id);
        invites.value = invites.value.filter((row) => row.id !== invite.id);
        toast.success(`Withdrew the invitation to ${invite.email}`);
    } catch (caught) {
        logger.warn("could not revoke an invite", caught);
        toast.error("Could not withdraw that invitation", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = undefined;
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
                        expires <RelativeTime :value="invite.expiresAt" />
                    </span>
                    <!-- Only while it is still a credential. A redeemed one is an account now, and
                         the thing to do with an account is below. -->
                    <Button
                        v-if="status(invite) === 'pending'"
                        size="sm"
                        variant="ghost"
                        :disabled="busy === invite.id"
                        @click="revoke(invite)"
                    >
                        Withdraw
                    </Button>
                </li>
            </ul>
        </section>

        <section class="flex flex-col gap-2">
            <h3 class="text-sm font-medium">Accounts</h3>

            <Skeleton v-if="loading && accounts.length === 0" class="h-16 w-full" />

            <ul v-else class="flex flex-col gap-2">
                <li
                    v-for="account in accounts"
                    :key="account.id"
                    class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm"
                    :class="account.disabledAt && 'opacity-60'"
                >
                    <span class="font-medium">{{ account.displayName }}</span>
                    <span class="text-xs text-muted-foreground">{{ account.email }}</span>
                    <span v-if="account.disabledAt" class="text-xs text-destructive">disabled</span>

                    <!-- An administrator is not offered controls over their own account: it is the one
                         change that can leave an instance with nobody able to make the next one. -->
                    <span v-if="account.id === me" class="ml-auto text-xs text-muted-foreground">
                        you &middot; {{ account.role }}
                    </span>
                    <template v-else>
                        <Select
                            class="ml-auto"
                            :model-value="account.role"
                            :disabled="busy === account.id"
                            @update:model-value="setAccountRole(account, $event)"
                        >
                            <SelectTrigger :aria-label="`Role for ${account.email}`" class="ml-auto w-36">
                                <SelectValue placeholder="Role" />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="member">Member</SelectItem>
                                <SelectItem value="admin">Administrator</SelectItem>
                            </SelectContent>
                        </Select>
                        <Button
                            size="sm"
                            :variant="account.disabledAt ? 'outline' : 'ghost'"
                            :disabled="busy === account.id"
                            @click="setDisabled(account, !account.disabledAt)"
                        >
                            {{ account.disabledAt ? "Enable" : "Disable" }}
                        </Button>
                    </template>
                </li>
            </ul>
        </section>

        <section class="flex flex-col gap-2">
            <h3 class="text-sm font-medium">This instance</h3>
            <!--
                What the deployment permits, as opposed to what a person prefers (ADR 0065). It sits
                under Admin rather than General for that reason: everybody on the instance lives with
                it, and only an administrator may move it.
            -->
            <div class="flex items-start gap-3 rounded-md border p-3">
                <div class="min-w-0 flex-1">
                    <p class="text-sm">Search the systems mirrors stand for</p>
                    <p class="mt-1 text-xs text-muted-foreground">
                        A mirror keeps a recent slice of a mail account, a chat server or a wiki. With this on,
                        searching one from its own panel also asks that system directly, so mail older than the slice
                        can be found and opened. It puts the search terms on somebody else's server, using the
                        credentials this instance holds — which is why it is off until you say otherwise.
                    </p>
                </div>
                <Switch
                    :model-value="upstreamSearch"
                    :disabled="savingSetting === 'upstreamSearch'"
                    aria-label="Search the systems mirrors stand for"
                    data-testid="instance-upstream-search"
                    @update:model-value="setUpstreamSearch($event)"
                />
            </div>
        </section>

        <ComingLater :milestone="5">More instance-wide settings</ComingLater>
    </div>
</template>
