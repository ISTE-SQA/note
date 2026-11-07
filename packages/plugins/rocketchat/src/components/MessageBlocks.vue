<script setup lang="ts">
import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { MarkdownView, type MentionRenderer } from "@note/editor-document";
import { ImageOff } from "@lucide/vue";
import { computed, ref } from "vue";
import BlockControl from "./BlockControl.vue";
import { fromRocketChat } from "../lib/outbound";
import { askForm, useFormHost } from "../lib/forms";
import type { BlockPicture } from "../lib/pictures";
import { pressKey, type UiBlock, type UiElement, type UiText } from "../lib/uikit";

/**
 * What an app drew in a message — a poll, an approval, a form's buttons — drawn from the blocks the
 * mirror stored (ADR 0230).
 *
 * Every shape here comes out of `readBlocks`, so this draws a closed vocabulary and nothing an app
 * wrote is ever markup: text is either text or RocketChat markdown through the same renderer as the
 * message around it. What it does not know how to draw it says so, in one line, rather than leaving
 * a poll that silently has no options.
 *
 * A press goes to the service (`interact`), which checks it against the stored blocks and tells
 * RocketChat as this account. The result is not drawn here: the app rewrites its message, and the
 * rewritten message arrives the way every edit does.
 */
const props = defineProps<{
    ctx: ContainerContext;
    /** The message the blocks are in — what the press is called on, so the platform checks it. */
    container: Container;
    blocks: UiBlock[];
    mention?: MentionRenderer;
    /** Drawn somewhere nothing should be pressed. The controls are shown, and still. */
    still?: boolean;
    /**
     * The image blocks' pictures the mirror fetched (`pictures.ts`), by the block's address. One that
     * is here is drawn; one that is not stays the card with a link, which is what it was before.
     */
    pictures?: ReadonlyMap<string, BlockPicture>;
}>();

const emit = defineEmits<{
    /** A fetched picture was clicked: the message opens the viewer on the room's pictures. */
    preview: [event: MouseEvent, containerId: string];
    /** A fetched picture has loaded, and the message is its final height. */
    shown: [];
}>();

/**
 * Offline, nothing here can be pressed (ADR 0230): a press is not deferrable, so it would only be
 * refused. Still and said, rather than a button whose answer is a toast after the click.
 */
const offline = computed(() => props.ctx.core.reachability.value === "offline");
const inert = computed(() => props.still || offline.value);
/** Whether there is anything to press at all, so the offline line is not drawn under a poll's text alone. */
const hasControls = computed(() =>
    props.blocks.some(
        (block) =>
            block.type === "actions" ||
            (block.type === "section" && block.accessory !== undefined && block.accessory.type !== "image")
    )
);

/** A fetched picture's shape for the stylesheet's sizing rule (`.chat-picture` in `style.css`). */
function shapeOf(picture: BlockPicture): Record<string, string> {
    return picture.width && picture.height ? { "--w": String(picture.width), "--h": String(picture.height) } : {};
}

/** Which control is waiting on its app (`pressKey`). One at a time, as with reactions. */
const pressing = ref("");
/** The view this message is drawn in, which shows a form its app opens (ADR 0231). */
const formHost = useFormHost();

async function press(element: UiElement, value: string | undefined): Promise<void> {
    if (pressing.value || inert.value || !("appId" in element)) {
        return;
    }
    pressing.value = pressKey(element, value);
    try {
        const answer = (await props.ctx.rpc({
            containerId: props.container.id,
            action: "interact",
            payload: { blockId: element.blockId, actionId: element.actionId, value }
        })) as { view?: string; form?: string; refused?: string } | null;
        if (answer?.refused) {
            // The app's own words, or RocketChat's when the app is not there (see `interact`).
            props.ctx.ui.toast(answer.refused, { kind: "error" });
        } else if (answer?.form && props.container.parentId) {
            // The app opened a form, which the service has put into a draft in this room (ADR 0231).
            askForm(props.container.parentId, answer.form, formHost);
        } else if (answer?.view) {
            // The app wants a dialog or a side panel, which this client does not draw. Said, so the
            // button is not a button that did nothing.
            props.ctx.ui.toast("This app wants to open a window Note cannot show", {
                description: "Continue in RocketChat to finish what you started.",
                kind: "info"
            });
        }
    } catch (error) {
        props.ctx.ui.toast(error instanceof Error ? error.message : "The app did not take that", { kind: "error" });
    } finally {
        pressing.value = "";
    }
}

function markdown(text: UiText): string {
    return fromRocketChat(text.text);
}
</script>

<template>
    <div class="chat-blocks mt-[0.35rem] flex max-w-[40rem] flex-col gap-[0.45rem]" data-testid="chat-blocks">
        <template v-for="(block, index) in blocks" :key="index">
            <div v-if="block.type === 'section'" class="flex items-start gap-3" data-block="section">
                <div class="min-w-0 flex-1">
                    <template v-if="block.text">
                        <MarkdownView
                            v-if="block.text.type === 'mrkdwn'"
                            :source="markdown(block.text)"
                            :mention="mention"
                        />
                        <p v-else class="m-0 whitespace-pre-wrap">{{ block.text.text }}</p>
                    </template>
                    <div
                        v-if="block.fields.length > 0"
                        class="mt-[0.25rem] grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-x-4 gap-y-[0.2rem]"
                    >
                        <template v-for="(field, at) in block.fields" :key="at">
                            <MarkdownView v-if="field.type === 'mrkdwn'" :source="markdown(field)" :mention="mention" />
                            <p v-else class="m-0 whitespace-pre-wrap">{{ field.text }}</p>
                        </template>
                    </div>
                </div>
                <BlockControl
                    v-if="block.accessory"
                    class="shrink-0"
                    :element="block.accessory"
                    :pressing="pressing"
                    :still="inert"
                    align="end"
                    @press="press(block.accessory!, $event)"
                />
            </div>

            <div
                v-else-if="block.type === 'actions'"
                class="flex flex-wrap items-center gap-[0.4rem]"
                data-block="actions"
            >
                <BlockControl
                    v-for="(element, at) in block.elements"
                    :key="at"
                    :element="element"
                    :pressing="pressing"
                    :still="inert"
                    @press="press(element, $event)"
                />
            </div>

            <div
                v-else-if="block.type === 'context'"
                class="chat-blocks-context flex flex-wrap items-center gap-x-[0.4rem] gap-y-[0.1rem] text-[0.75rem] text-muted-foreground"
                data-block="context"
            >
                <template v-for="(element, at) in block.elements" :key="at">
                    <span v-if="element.type === 'image'" class="inline-flex items-center gap-1">
                        <ImageOff class="size-3" aria-hidden="true" />{{ element.altText }}
                    </span>
                    <MarkdownView
                        v-else-if="element.type === 'mrkdwn'"
                        :source="markdown(element)"
                        :mention="mention"
                    />
                    <span v-else class="whitespace-pre-wrap">{{ element.text }}</span>
                </template>
            </div>

            <hr v-else-if="block.type === 'divider'" class="my-[0.1rem] border-0 border-t border-border" />

            <!-- Fetched by the mirror and served from this origin (`pictures.ts`), so it is drawn like
                 any picture in a message: the shape reserved before it loads, the viewer on a click. -->
            <button
                v-else-if="block.type === 'image' && pictures?.get(block.imageUrl)"
                type="button"
                class="chat-picture block cursor-zoom-in overflow-hidden rounded-lg border border-border bg-none p-0"
                :style="shapeOf(pictures.get(block.imageUrl)!)"
                :aria-label="`Show ${block.title?.text || block.altText || 'the picture'}`"
                data-block="image"
                @click="emit('preview', $event, pictures.get(block.imageUrl)!.containerId)"
            >
                <img
                    :src="pictures.get(block.imageUrl)!.src"
                    :alt="block.title?.text || block.altText"
                    :width="pictures.get(block.imageUrl)!.width"
                    :height="pictures.get(block.imageUrl)!.height"
                    data-slot="chat-image"
                    :data-container-id="pictures.get(block.imageUrl)!.containerId"
                    @load="emit('shown')"
                    @error="emit('shown')"
                />
            </button>
            <!-- Not loaded: plugin code may fetch pictures from this origin only (D4). The link is a
                 person choosing to go there, which is a different thing from the page doing it. -->
            <div
                v-else-if="block.type === 'image'"
                class="flex items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-[0.8125rem] text-muted-foreground"
                data-block="image"
            >
                <ImageOff class="size-4 shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{{ block.title?.text || block.altText || "A picture" }}</span>
                <a
                    v-if="block.imageUrl"
                    class="shrink-0 text-primary hover:underline"
                    :href="block.imageUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    >Open</a
                >
            </div>

            <div
                v-else-if="block.type === 'callout'"
                class="rounded-md border-l-[3px] bg-muted/40 px-3 py-2"
                :class="{
                    'border-l-primary': block.variant === 'info',
                    'border-l-emerald-500': block.variant === 'success',
                    'border-l-amber-500': block.variant === 'warning',
                    'border-l-destructive': block.variant === 'danger'
                }"
                data-block="callout"
            >
                <p v-if="block.title" class="m-0 font-medium">{{ block.title.text }}</p>
                <MarkdownView v-if="block.text.type === 'mrkdwn'" :source="markdown(block.text)" :mention="mention" />
                <p v-else class="m-0 whitespace-pre-wrap">{{ block.text.text }}</p>
            </div>

            <p
                v-else-if="block.type === 'unsupported'"
                class="m-0 text-[0.75rem] text-muted-foreground italic"
                data-block="unsupported"
            >
                {{ block.text ? `${block.text} — ` : "" }}part of this message can only be used in RocketChat
            </p>
        </template>
        <p
            v-if="offline && !still && hasControls"
            class="m-0 text-[0.75rem] text-muted-foreground"
            data-testid="chat-blocks-offline"
        >
            Offline — these buttons need a connection to RocketChat.
        </p>
    </div>
</template>
