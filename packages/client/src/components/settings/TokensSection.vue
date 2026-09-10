<script setup lang="ts">
import { logger } from "@/lib/logger";
import { api, currentUser } from "@/state/auth";
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { NumberInput } from "@note/ui/number-input";
import { Checkbox } from "@note/ui/checkbox";
import { copyText } from "@note/ui/lib/clipboard";
import { adminOnlyScopes, tokenScopes, type ApiToken, type TokenScope } from "@note/protocol";
import { Check, Copy, KeyRound, Loader2, Trash2 } from "@lucide/vue";
import { computed, onMounted, ref } from "vue";

/**
 * Personal access tokens (ADR 0100).
 *
 * Available to everybody, because the scopes are what decide what a token can do and one of them
 * happening to need an administrator is not a reason to hide the section from members — they would
 * then have no way to hold a `releases:read` token, which there is no reason to withhold.
 *
 * The secret is shown **once**, in a panel that stays until it is dismissed. There is no route that
 * returns it again, which is the point: a credential a server can show you twice is a credential a
 * server can leak. The panel says so rather than letting somebody discover it later.
 */

const tokens = ref<ApiToken[]>([]);
const loading = ref(true);
const busy = ref(false);
const problem = ref<string | undefined>(undefined);

const name = ref("");
// `undefined` while the box is empty mid-edit — `NumberInput` reports what is in it, and there is
// nothing in it. `expiresInDays` falls back below rather than sending NaN.
const days = ref<number | undefined>(90);
const chosen = ref<TokenScope[]>([]);
const created = ref<{ secret: string; name: string } | undefined>(undefined);
const copied = ref(false);

const isAdmin = computed(() => currentUser.value?.role === "admin");

/** Every scope, with the ones this account may not hold marked rather than hidden. */
const offered = computed(() =>
    tokenScopes.map((scope) => ({
        scope,
        adminOnly: (adminOnlyScopes as readonly string[]).includes(scope),
        allowed: !(adminOnlyScopes as readonly string[]).includes(scope) || isAdmin.value
    }))
);

const describe: Record<TokenScope, string> = {
    "releases:read": "Read the desktop releases this instance serves.",
    "releases:write": "Publish a desktop release. Administrators only."
};

async function load(): Promise<void> {
    loading.value = true;
    try {
        tokens.value = await api.listTokens();
    } catch (error) {
        logger.warn("could not list tokens", error);
        problem.value = "Could not load your tokens.";
    } finally {
        loading.value = false;
    }
}

/** reka's checkbox reports `"indeterminate"` as well as a boolean; only a true is a grant. */
function toggle(scope: TokenScope, on: boolean | "indeterminate"): void {
    chosen.value = on === true ? [...chosen.value, scope] : chosen.value.filter((entry) => entry !== scope);
}

async function create(): Promise<void> {
    if (!name.value.trim() || chosen.value.length === 0) {
        return;
    }
    busy.value = true;
    problem.value = undefined;
    try {
        const answer = await api.createToken({
            name: name.value.trim(),
            scopes: chosen.value,
            expiresInDays: days.value ?? 90
        });
        created.value = { secret: answer.secret, name: answer.token.name };
        copied.value = false;
        name.value = "";
        chosen.value = [];
        await load();
    } catch (error) {
        logger.warn("could not create a token", error);
        problem.value = error instanceof Error ? error.message : "Could not create that token.";
    } finally {
        busy.value = false;
    }
}

async function revoke(token: ApiToken): Promise<void> {
    busy.value = true;
    try {
        await api.revokeToken(token.id);
        await load();
    } catch (error) {
        logger.warn("could not revoke a token", error);
        problem.value = "Could not revoke that token.";
    } finally {
        busy.value = false;
    }
}

async function copy(): Promise<void> {
    if (!created.value) {
        return;
    }
    copied.value = await copyText(created.value.secret);
}

function when(value: string | null): string {
    return value ? new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" }) : "never";
}

/** A token is live, revoked, or simply out of date — three states, and the row says which. */
function status(token: ApiToken): { label: string; tone: string } {
    if (token.revokedAt) {
        return { label: "Revoked", tone: "text-muted-foreground" };
    }
    if (new Date(token.expiresAt).getTime() <= Date.now()) {
        return { label: "Expired", tone: "text-muted-foreground" };
    }
    return { label: `Expires ${when(token.expiresAt)}`, tone: "text-muted-foreground" };
}

onMounted(load);
</script>

<template>
    <section class="flex flex-col gap-6" data-testid="tokens-section">
        <div>
            <h2 class="text-lg font-medium">Access tokens</h2>
            <p class="mt-1 text-sm text-muted-foreground">
                For scripts that talk to this instance. A token carries only the permissions you give it, and can be
                revoked at any time.
            </p>
        </div>

        <!-- Shown once, and the panel says so. There is no route that returns a secret again. -->
        <div
            v-if="created"
            class="flex flex-col gap-2 rounded-lg border border-primary/40 bg-primary/5 p-4"
            data-testid="token-secret"
        >
            <div class="flex items-center gap-2 text-sm font-medium">
                <KeyRound class="size-4" />
                {{ created.name }}
            </div>
            <p class="text-xs text-muted-foreground">
                Copy it now — this is the only time it is shown. If you lose it, make another one.
            </p>
            <code class="break-all rounded bg-background px-2 py-1.5 font-mono text-xs">{{ created.secret }}</code>
            <div class="flex gap-2">
                <Button size="sm" variant="outline" data-testid="token-copy" @click="copy">
                    <component :is="copied ? Check : Copy" class="size-3.5" />
                    {{ copied ? "Copied" : "Copy" }}
                </Button>
                <Button size="sm" variant="ghost" @click="created = undefined">Done</Button>
            </div>
        </div>

        <form class="flex flex-col gap-3 rounded-lg border p-4" @submit.prevent="create">
            <div class="flex flex-col gap-1.5">
                <Label for="token-name">Name</Label>
                <Input id="token-name" v-model="name" placeholder="release uploader" :disabled="busy" />
            </div>

            <fieldset class="flex flex-col gap-2">
                <legend class="mb-1 text-sm font-medium">Permissions</legend>
                <label
                    v-for="entry in offered"
                    :key="entry.scope"
                    class="flex items-start gap-2 text-sm"
                    :class="!entry.allowed && 'opacity-60'"
                >
                    <Checkbox
                        :model-value="chosen.includes(entry.scope)"
                        :disabled="!entry.allowed || busy"
                        :data-testid="`token-scope-${entry.scope}`"
                        class="mt-0.5"
                        @update:model-value="(on: boolean | 'indeterminate') => toggle(entry.scope, on)"
                    />
                    <span>
                        <code class="font-mono text-xs">{{ entry.scope }}</code>
                        <span class="block text-xs text-muted-foreground">
                            {{ describe[entry.scope] }}
                            <template v-if="entry.adminOnly && !isAdmin">You are not an administrator.</template>
                        </span>
                    </span>
                </label>
            </fieldset>

            <div class="flex flex-col gap-1.5">
                <Label for="token-days">Expires in (days)</Label>
                <NumberInput id="token-days" v-model="days" :min="1" :max="365" :disabled="busy" class="max-w-40" />
            </div>

            <div>
                <Button
                    type="submit"
                    size="sm"
                    data-testid="token-create"
                    :disabled="busy || !name.trim() || chosen.length === 0"
                >
                    <Loader2 v-if="busy" class="size-3.5 animate-spin" />
                    Create token
                </Button>
            </div>
            <p v-if="problem" class="select-text text-xs text-destructive" data-testid="token-error">{{ problem }}</p>
        </form>

        <div class="flex flex-col gap-2">
            <h3 class="text-sm font-medium">Your tokens</h3>
            <p v-if="loading" class="text-xs text-muted-foreground">Loading…</p>
            <p v-else-if="tokens.length === 0" class="text-xs text-muted-foreground" data-testid="tokens-empty">
                You have no access tokens.
            </p>
            <div
                v-for="token in tokens"
                v-else
                :key="token.id"
                class="flex items-center gap-3 rounded-md border px-3 py-2"
                data-testid="token-row"
            >
                <div class="min-w-0 flex-1">
                    <div class="truncate text-sm">{{ token.name }}</div>
                    <div class="text-xs text-muted-foreground">
                        {{ token.scopes.join(", ") || "no permissions" }} · last used {{ when(token.lastUsedAt) }}
                    </div>
                </div>
                <span class="text-xs" :class="status(token).tone">{{ status(token).label }}</span>
                <Button
                    v-if="!token.revokedAt"
                    size="sm"
                    variant="ghost"
                    :disabled="busy"
                    data-testid="token-revoke"
                    :aria-label="`Revoke ${token.name}`"
                    @click="revoke(token)"
                >
                    <Trash2 class="size-3.5" />
                </Button>
            </div>
        </div>
    </section>
</template>
