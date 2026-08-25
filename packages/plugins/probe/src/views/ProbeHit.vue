<script setup lang="ts">
import type { ContainerSearchHit, HitLocation } from "@note/plugin-api";

/**
 * **A test fixture, like the rest of this plugin.** It is the search panel's half of the isolation
 * claim in Note.md §2.4, for the surface ADR 0059 added.
 *
 * A hit's row is drawn by whoever declared the hit's *type* — so a search under a folder that
 * contains a probe container puts this component into a list otherwise drawn by the shell, beside
 * rows belonging to other plugins. ADR 0059 says every such row gets a **shadow root of its own**
 * with only its own plugin's stylesheets adopted, and `style.css` here is hostile enough to prove it:
 * `* { color: rgb(255, 0, 0) !important }`.
 *
 * So there are two assertions, and they are the same one seen from either side:
 *
 * - inside this row, `[data-testid="probe-hit-title"]` computes to `rgb(255, 0, 0)`;
 * - the rows either side of it, and the panel's own heading, do not.
 *
 * If the panel ever adopts the union of every contributing plugin's sheets into one root — the
 * cheaper design ADR 0059 rejects — the first assertion still passes and the second fails, which is
 * exactly the failure that would otherwise be found by a user noticing that their mail turned red.
 */
/**
 * `location` is the second claim this fixture carries (ADR 0064): a row's first line is where the hit
 * is, computed by the shell relative to what is being searched, and it is the shell's arithmetic that
 * a browser test can otherwise only reach through somebody else's chat server. `probe-nest` declares
 * `searchCapture`, so a probe inside one is exactly the shape the rule was written for — the nest is
 * named in the palette and is not named in the nest's own panel.
 */
defineProps<{ hit: ContainerSearchHit; location: HitLocation }>();
</script>

<template>
    <div class="probe-hit" data-testid="probe-hit">
        <span class="probe-hit-title" data-testid="probe-hit-title">{{ hit.title || "Untitled" }}</span>
        <span class="probe-hit-where" data-testid="probe-hit-where">{{ location.text }}</span>
        <span class="probe-result">isolation probe</span>
    </div>
</template>
