<script setup lang="ts">
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiRequestError } from "@/lib/api";
import { login } from "@/state/auth";
import { nextTick, ref, useTemplateRef } from "vue";
import { useRoute, useRouter } from "vue-router";

const router = useRouter();
const route = useRoute();

const email = ref("");
const password = ref("");
const totpCode = ref("");
/** The form is one step until the server tells us the account has a second factor. */
const needsTotp = ref(false);
const error = ref("");
const busy = ref(false);
const totpInput = useTemplateRef<HTMLInputElement>("totpInput");

async function submit(): Promise<void> {
    if (busy.value) {
        return;
    }
    busy.value = true;
    error.value = "";
    try {
        await login(email.value, password.value, needsTotp.value ? totpCode.value : undefined);
        const redirect = route.query.redirect;
        await router.replace(typeof redirect === "string" ? redirect : "/");
    } catch (caught) {
        if (caught instanceof ApiRequestError && caught.code === "totp_required") {
            needsTotp.value = true;
            await nextTick();
            totpInput.value?.focus();
        } else if (caught instanceof ApiRequestError) {
            error.value = caught.message;
        } else {
            error.value = "Something went wrong. Try again.";
        }
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <main class="flex h-full items-center justify-center bg-background p-6">
        <Card class="w-full max-w-sm">
            <CardHeader>
                <CardTitle class="text-2xl"> Note </CardTitle>
                <CardDescription>Sign in to continue.</CardDescription>
            </CardHeader>
            <CardContent>
                <form class="flex flex-col gap-4" @submit.prevent="submit">
                    <div class="flex flex-col gap-2">
                        <Label for="email">Email</Label>
                        <Input
                            id="email"
                            v-model="email"
                            type="email"
                            autocomplete="username"
                            required
                            :disabled="needsTotp"
                        />
                    </div>
                    <div class="flex flex-col gap-2">
                        <Label for="password">Password</Label>
                        <Input
                            id="password"
                            v-model="password"
                            type="password"
                            autocomplete="current-password"
                            required
                            :disabled="needsTotp"
                        />
                    </div>
                    <div v-if="needsTotp" class="flex flex-col gap-2">
                        <Label for="totp">Authentication code</Label>
                        <Input
                            id="totp"
                            ref="totpInput"
                            v-model="totpCode"
                            inputmode="numeric"
                            autocomplete="one-time-code"
                            maxlength="6"
                            required
                        />
                    </div>
                    <p v-if="error" class="text-sm text-destructive" role="alert">
                        {{ error }}
                    </p>
                    <Button type="submit" :disabled="busy">
                        {{ busy ? "Signing in…" : "Sign in" }}
                    </Button>
                </form>
            </CardContent>
        </Card>
    </main>
</template>
