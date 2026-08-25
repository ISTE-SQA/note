<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { logger } from "@/lib/logger";
import { api } from "@/state/auth";
import { computed, ref } from "vue";
import { toast } from "vue-sonner";

/**
 * Changing your own password (§6.4; the first of Milestone 5's four stubs).
 *
 * Three fields rather than two: the confirmation is not ceremony here, because a mistyped new
 * password on an account with no reset flow — this instance is invite-only and has no mail on the
 * signup path — is an account nobody can get back into. The server re-asks for the current one and
 * signs every other device out on success, which is said out loud below rather than left to be
 * discovered when a phone stops working.
 */

/** The floor the server enforces (`passwordSchema`), restated so the form can say it first. */
const minimum = 12;

const current = ref("");
const next = ref("");
const again = ref("");
const busy = ref(false);

const mismatch = computed(() => again.value.length > 0 && next.value !== again.value);
const tooShort = computed(() => next.value.length > 0 && next.value.length < minimum);
const ready = computed(
    () => current.value.length > 0 && next.value.length >= minimum && next.value === again.value && !busy.value
);

async function submit(): Promise<void> {
    if (!ready.value) {
        return;
    }
    busy.value = true;
    try {
        await api.changePassword(current.value, next.value);
        current.value = "";
        next.value = "";
        again.value = "";
        toast.success("Password changed", { description: "Every other device has been signed out." });
    } catch (caught) {
        logger.warn("could not change the password", caught);
        toast.error("Could not change your password", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <section class="flex flex-col gap-3 rounded-lg border p-4">
        <div>
            <h3 class="text-sm font-medium">Password</h3>
            <p class="text-sm text-muted-foreground">
                Changing it signs you out everywhere else. That is not optional: the usual reason to change a password
                is that somebody else has it, and they are holding a session, not the password.
            </p>
        </div>

        <form class="flex flex-col gap-3" @submit.prevent="submit">
            <div class="grid gap-2 sm:grid-cols-[10rem_1fr] sm:items-center">
                <Label for="password-current">Current password</Label>
                <Input
                    id="password-current"
                    v-model="current"
                    class="max-w-sm"
                    type="password"
                    autocomplete="current-password"
                    :disabled="busy"
                />

                <Label for="password-new">New password</Label>
                <Input
                    id="password-new"
                    v-model="next"
                    class="max-w-sm"
                    type="password"
                    autocomplete="new-password"
                    :disabled="busy"
                />

                <Label for="password-again">Again</Label>
                <Input
                    id="password-again"
                    v-model="again"
                    class="max-w-sm"
                    type="password"
                    autocomplete="new-password"
                    :disabled="busy"
                />
            </div>

            <p v-if="tooShort" class="text-xs text-destructive">At least {{ minimum }} characters.</p>
            <p v-else-if="mismatch" class="text-xs text-destructive">Those two do not match.</p>
            <p v-else class="text-xs text-muted-foreground">At least {{ minimum }} characters.</p>

            <div>
                <Button type="submit" size="sm" :disabled="!ready" data-testid="change-password">
                    Change password
                </Button>
            </div>
        </form>
    </section>
</template>
