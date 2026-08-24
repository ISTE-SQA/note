<script setup lang="ts">
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, onMounted, ref, shallowRef } from "vue";
import { registerNest } from "../lib/nests";

/**
 * **A test fixture, like the rest of this plugin.** This one is for capture (ADR 0060).
 *
 * A container type that declares `searchCapture` is claiming to be an application over everything
 * beneath it: a hit inside its subtree opens *it*, and is then handed to its `reveal` to be shown in
 * place. RocketChat and mail both make that claim, and neither can be stood up by the end-to-end
 * suite — one needs a live chat server and the other an IMAP account. So the machinery that decides
 * where a search hit opens had no browser test at all, which is precisely the machinery that got
 * three ordering bugs wrong in a row: a reveal that fired before the plugin existed, a wait keyed on
 * a tab that did not exist yet, and a view that scrolled itself back where it started.
 *
 * This is the smallest thing that makes those assertable. A nest holds probes, captures its subtree,
 * and says out loud which of them it was asked to show.
 *
 * The reveal reaches **this component**, through a navigator registered on mount (`lib/nests.ts`),
 * rather than writing view state the container type could write on its own. That is the whole
 * difference between a test and a decoration: see the note in `lib/nests.ts`.
 */
const props = defineProps<{ ctx: ContainerContext }>();

const children = shallowRef<Container[]>([]);
const failure = shallowRef("");

/** Which child the shell asked this nest to show. In the view, so it survives a pane being split. */
const revealed = props.ctx.view.ref<string | undefined>("revealed", undefined);
/** Whether the children have arrived, so "nothing revealed" cannot be mistaken for "still loading". */
const listed = ref(false);

const shown = computed(() => children.value.find((child) => child.id === revealed.value));

onMounted(async () => {
    props.ctx.onDispose(
        registerNest(props.ctx, {
            show(containerId: string): boolean {
                revealed.value = containerId;
                return true;
            }
        })
    );
    try {
        const page = await props.ctx.containers.children(props.ctx.containerId, { limit: 100 });
        children.value = page.items;
    } catch (error) {
        failure.value = error instanceof Error ? error.message : String(error);
    } finally {
        listed.value = true;
    }
});
</script>

<template>
    <div class="probe" data-slot="probe-nest">
        <h1 class="probe-heading" data-testid="probe-nest-heading">{{ ctx.container.value.title || "Nest" }}</h1>
        <!--
            The assertion surface. `data-revealed` carries the id so a test can be exact about it, and
            the text carries the title so a failure reads as something other than two uuids.
        -->
        <p class="probe-lead" data-testid="probe-nest-revealed" :data-revealed="revealed ?? ''">
            {{ shown ? shown.title : listed ? "nothing revealed" : "listing…" }}
        </p>
        <p v-if="failure" class="probe-result">{{ failure }}</p>
        <ul v-else class="probe-nest-children">
            <li v-for="child in children" :key="child.id" :data-child="child.id">{{ child.title }}</li>
        </ul>
    </div>
</template>
