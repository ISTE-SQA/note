<script setup lang="ts">
import ComingLater from "@/components/settings/ComingLater.vue";
import { Label } from "@/components/ui/label";
import { currentUser } from "@/state/auth";
</script>

<template>
    <div v-if="currentUser" class="flex flex-col gap-6">
        <!-- Read-only on purpose: changing a display name or an email is an account operation with a
             re-verification story attached, and that story is Milestone 5's. -->
        <section class="grid gap-4 sm:grid-cols-[8rem_1fr] sm:items-center">
            <Label>Name</Label>
            <p class="text-sm">{{ currentUser.displayName }}</p>

            <Label>Email</Label>
            <p class="text-sm">{{ currentUser.email }}</p>

            <Label>Role</Label>
            <p class="text-sm capitalize">{{ currentUser.role }}</p>

            <Label>Two-factor</Label>
            <p class="text-sm">{{ currentUser.totpEnabled ? "Enabled" : "Not enrolled" }}</p>
        </section>

        <ComingLater :milestone="5">
            Changing your password, enrolling in TOTP and signing other sessions out
        </ComingLater>
    </div>
</template>
