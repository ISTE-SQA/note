<script setup lang="ts">
import { Button } from "@note/ui/button";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { logger } from "@/lib/logger";
import { api, currentUser, rememberUser } from "@/state/auth";
import { computed, ref } from "vue";
import { encode } from "uqr";
import { toast } from "vue-sonner";

/**
 * Enrolling in TOTP, and removing it (§6.4; the second of Milestone 5's stubs).
 *
 * The verification half has existed since Milestone 0 — an account with `totpEnabled` has always been
 * asked for a code at login — and the only thing missing was a way to become such an account. So this
 * is a two-step form and nothing more: the server generates a secret and stores it **unconfirmed**,
 * and one correct code is what turns the factor on. Abandoning the form leaves an account that still
 * signs in exactly as it did.
 *
 * The QR is drawn from the `otpauth:` URI rather than fetched, because sending a URI that contains a
 * shared secret to an image service is the one thing this must not do. Black on white in both themes:
 * a scanner wants contrast in the direction it expects, and an inverted code is one many will refuse.
 *
 * It is an `<svg>` in the template rather than a rendered string through `v-html`. `uqr` will hand
 * back finished markup, and nothing in this codebase hands anything to `v-html` — two components say
 * so in as many words. Encoding to a matrix and drawing the dark squares is the same picture with no
 * exception to make, and it lets the light modules be a real element the theme can see.
 *
 * `data[row][column]`, checked rather than assumed: a transposed matrix is a mirrored code that looks
 * perfectly well-formed in a screenshot — three finder patterns, right size — and scans as nothing.
 * Compared against `uqr`'s own renderer with the mask pinned on both sides (they choose different
 * masks otherwise, and then two correct pictures disagree about every module).
 */

type Stage = "idle" | "password" | "confirm";

const stage = ref<Stage>("idle");
const password = ref("");
const code = ref("");
const busy = ref(false);
const secret = ref("");
const uri = ref("");
/** Set when removing rather than enrolling; the password step serves both. */
const removing = ref(false);

const enabled = computed(() => currentUser.value?.totpEnabled === true);
/** The dark modules, as `[column, row]` pairs over a grid `size` wide. Empty until enrolment begins. */
const qr = computed(() => {
    if (!uri.value) {
        return undefined;
    }
    const { size, data } = encode(uri.value);
    const modules: Array<[number, number]> = [];
    for (const [row, cells] of data.entries()) {
        for (const [column, dark] of cells.entries()) {
            if (dark) {
                modules.push([column, row]);
            }
        }
    }
    // One module of quiet zone on each side. Less than the spec's four, which at this size would be
    // most of the picture; scanners in practice want *some* margin rather than exactly four.
    return { size, modules, extent: size + 2 };
});

function begin(remove: boolean): void {
    removing.value = remove;
    password.value = "";
    code.value = "";
    stage.value = "password";
}

function cancel(): void {
    stage.value = "idle";
    password.value = "";
    code.value = "";
    secret.value = "";
    uri.value = "";
}

/** The password step: it either hands back a secret to confirm, or removes the factor outright. */
async function submitPassword(): Promise<void> {
    if (password.value === "" || busy.value) {
        return;
    }
    busy.value = true;
    try {
        if (removing.value) {
            rememberUser(await api.disableTotp(password.value));
            cancel();
            toast.success("Authenticator app removed");
            return;
        }
        const enrolment = await api.beginTotp(password.value);
        secret.value = enrolment.secret;
        uri.value = enrolment.uri;
        password.value = "";
        stage.value = "confirm";
    } catch (caught) {
        logger.warn("could not start TOTP enrolment", caught);
        toast.error(removing.value ? "Could not remove it" : "Could not start enrolment", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = false;
    }
}

async function confirm(): Promise<void> {
    if (!/^\d{6}$/.test(code.value) || busy.value) {
        return;
    }
    busy.value = true;
    try {
        rememberUser(await api.confirmTotp(code.value));
        cancel();
        toast.success("Authenticator app enrolled", { description: "You will be asked for a code when you sign in." });
    } catch (caught) {
        logger.warn("could not confirm TOTP enrolment", caught);
        toast.error("That code was not accepted", {
            description: caught instanceof Error ? caught.message : String(caught)
        });
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <section class="flex flex-col gap-3 rounded-lg border p-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
                <h3 class="text-sm font-medium">Authenticator app</h3>
                <p class="text-sm text-muted-foreground">
                    {{
                        enabled
                            ? "A six-digit code is asked for after your password."
                            : "A second factor for signing in with a password. A passkey does not need one."
                    }}
                </p>
            </div>
            <Button
                v-if="stage === 'idle'"
                size="sm"
                :variant="enabled ? 'outline' : 'default'"
                data-testid="totp-begin"
                @click="begin(enabled)"
            >
                {{ enabled ? "Remove" : "Set up" }}
            </Button>
        </div>

        <form v-if="stage === 'password'" class="flex flex-col gap-2" @submit.prevent="submitPassword">
            <Label for="totp-password">
                {{ removing ? "Confirm your password to remove it" : "Confirm your password to begin" }}
            </Label>
            <div class="flex flex-wrap gap-2">
                <Input
                    id="totp-password"
                    v-model="password"
                    class="max-w-xs"
                    type="password"
                    autocomplete="current-password"
                    :disabled="busy"
                />
                <Button type="submit" size="sm" :disabled="busy || password === ''">Continue</Button>
                <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="cancel">Cancel</Button>
            </div>
        </form>

        <div v-else-if="stage === 'confirm'" class="flex flex-col gap-3">
            <div class="flex flex-wrap items-start gap-4">
                <!-- Drawn here, from the URI the server just handed over. It carries the secret, so
                     it is never sent anywhere to be turned into a picture. -->
                <svg
                    v-if="qr"
                    class="size-40 rounded-md"
                    data-testid="totp-qr"
                    :viewBox="`0 0 ${qr.extent} ${qr.extent}`"
                    shape-rendering="crispEdges"
                    role="img"
                    aria-label="QR code for the authenticator app"
                >
                    <rect :width="qr.extent" :height="qr.extent" fill="#ffffff" />
                    <rect
                        v-for="([column, row], index) in qr.modules"
                        :key="index"
                        :x="column + 1"
                        :y="row + 1"
                        width="1"
                        height="1"
                        fill="#000000"
                    />
                </svg>
                <div class="flex flex-col gap-1 text-sm">
                    <p>Scan this with your authenticator app.</p>
                    <p class="text-muted-foreground">Or type the key in, if the camera is on the other device:</p>
                    <code class="select-all break-all rounded bg-muted px-2 py-1 text-xs" data-testid="totp-secret">{{
                        secret
                    }}</code>
                </div>
            </div>

            <form class="flex flex-col gap-2" @submit.prevent="confirm">
                <Label for="totp-code">Then enter the code it shows</Label>
                <div class="flex flex-wrap gap-2">
                    <Input
                        id="totp-code"
                        v-model="code"
                        class="w-32 tracking-[0.3em]"
                        inputmode="numeric"
                        autocomplete="one-time-code"
                        maxlength="6"
                        placeholder="000000"
                        :disabled="busy"
                    />
                    <Button
                        type="submit"
                        size="sm"
                        :disabled="busy || !/^\d{6}$/.test(code)"
                        data-testid="totp-confirm"
                    >
                        Turn it on
                    </Button>
                    <Button type="button" size="sm" variant="ghost" :disabled="busy" @click="cancel">Cancel</Button>
                </div>
            </form>
        </div>
    </section>
</template>
