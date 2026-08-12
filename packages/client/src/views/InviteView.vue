<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiRequestError } from "@/lib/api";
import { redeemInvite } from "@/state/auth";
import { computed, ref } from "vue";
import { useRoute, useRouter } from "vue-router";

/**
 * The whole of the signup path (D15): an account only comes into existence by redeeming an invite an
 * administrator issued. The token is in the URL, so the form asks only for a name and a password.
 */
const route = useRoute();
const router = useRouter();

const token = computed(() => String(route.params.token ?? ""));
const displayName = ref("");
const password = ref("");
const confirmation = ref("");
const error = ref("");
const busy = ref(false);

const passwordProblem = computed(() => {
    if (password.value.length > 0 && password.value.length < 12) {
        return "Use at least 12 characters.";
    }
    if (confirmation.value.length > 0 && confirmation.value !== password.value) {
        return "The two passwords do not match.";
    }
    return "";
});

async function submit(): Promise<void> {
    if (busy.value || passwordProblem.value) {
        return;
    }
    busy.value = true;
    error.value = "";
    try {
        await redeemInvite(token.value, displayName.value, password.value);
        await router.replace("/");
    } catch (caught) {
        error.value = caught instanceof ApiRequestError ? caught.message : "Something went wrong. Try again.";
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <main class="flex h-full items-center justify-center bg-background p-6">
        <div class="flex w-full max-w-sm flex-col items-center gap-6">
            <div class="flex flex-col items-center gap-3">
                <BrandMark class="size-12" />
                <h1 class="text-2xl font-semibold tracking-tight">Note</h1>
            </div>

            <Card class="w-full">
                <CardHeader>
                    <CardTitle>Create your account</CardTitle>
                    <CardDescription>You were invited to Note.</CardDescription>
                </CardHeader>
                <CardContent>
                    <!-- `name` on every field, for the reason spelled out in `LoginView.vue`: a
                         password manager will not offer to remember what it cannot submit. -->
                    <form class="flex flex-col gap-4" @submit.prevent="submit">
                        <div class="flex flex-col gap-2">
                            <Label for="name">Display name</Label>
                            <Input id="name" v-model="displayName" name="name" autocomplete="name" required />
                        </div>
                        <div class="flex flex-col gap-2">
                            <Label for="password">Password</Label>
                            <Input
                                id="password"
                                v-model="password"
                                name="password"
                                type="password"
                                autocomplete="new-password"
                                required
                            />
                        </div>
                        <div class="flex flex-col gap-2">
                            <Label for="confirm">Repeat password</Label>
                            <Input
                                id="confirm"
                                v-model="confirmation"
                                name="confirm"
                                type="password"
                                autocomplete="new-password"
                                required
                            />
                        </div>
                        <p v-if="passwordProblem" class="text-sm text-muted-foreground">
                            {{ passwordProblem }}
                        </p>
                        <p v-if="error" class="text-sm text-destructive" role="alert">
                            {{ error }}
                        </p>
                        <Button type="submit" :disabled="busy || Boolean(passwordProblem)">
                            {{ busy ? "Creating…" : "Create account" }}
                        </Button>
                    </form>
                </CardContent>
            </Card>
        </div>
    </main>
</template>
