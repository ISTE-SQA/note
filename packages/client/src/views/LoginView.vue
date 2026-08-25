<script setup lang="ts">
import BrandMark from "@/components/BrandMark.vue";
import { Button } from "@note/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@note/ui/card";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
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
/** Reached through `$el`: a `ref` on `Input` is the component, which has no `focus` — see `StartPage`. */
const totpInput = useTemplateRef<InstanceType<typeof Input>>("totpInput");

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
            (totpInput.value?.$el as HTMLInputElement | undefined)?.focus();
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
        <div class="flex w-full max-w-sm flex-col items-center gap-6">
            <!-- The mark, at the one size it is ever seen large. Everywhere else in the shell it is
                 twenty-eight pixels in the rail; this is the screen that gets to say the name. -->
            <div class="flex flex-col items-center gap-3">
                <BrandMark class="size-12" />
                <h1 class="text-2xl font-semibold tracking-tight">Note</h1>
            </div>

            <Card class="w-full">
                <CardHeader>
                    <CardTitle>Sign in</CardTitle>
                    <CardDescription>Accounts are created by invitation.</CardDescription>
                </CardHeader>
                <CardContent>
                    <!--
                        `name` on both fields, and not only `id`: a browser's password manager reads the
                        form the way a server would, and a field with no name is a field it cannot
                        submit, so Chrome declines to treat the pair as credentials however it is
                        labelled. `autocomplete` alone is not enough — it says what a field *is*, not
                        that there is a form here worth saving.

                        The password stays in the DOM while the second factor is asked for, disabled
                        rather than removed, for the same reason: a login form that loses its password
                        field mid-flow never gets the offer to remember it.
                    -->
                    <form class="flex flex-col gap-4" @submit.prevent="submit">
                        <div class="flex flex-col gap-2">
                            <Label for="email">Email</Label>
                            <Input
                                id="email"
                                v-model="email"
                                name="email"
                                type="email"
                                autocomplete="username"
                                autocapitalize="none"
                                spellcheck="false"
                                required
                                :disabled="needsTotp"
                            />
                        </div>
                        <div class="flex flex-col gap-2">
                            <Label for="password">Password</Label>
                            <Input
                                id="password"
                                v-model="password"
                                name="password"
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
                                name="totp"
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
        </div>
    </main>
</template>
