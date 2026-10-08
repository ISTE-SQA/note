<script setup lang="ts">
import type { OfficeFormat } from "../lib/config";
import type { ContainerContext } from "@note/plugin-api";
import { onBeforeUnmount, onMounted, ref } from "vue";
import docxFrame from "../office/docx.ts?worker&url";
import pptxFrame from "../office/pptx.ts?worker&url";
import xlsxFrame from "../office/xlsx.ts?worker&url";
import docxParser from "ooxml-dist/docx_parser_bg.wasm?url";
import pptxParser from "ooxml-dist/pptx_parser_bg.wasm?url";
import xlsxParser from "ooxml-dist/xlsx_parser_bg.wasm?url";

/**
 * A Word document, a presentation or a workbook, drawn by a renderer that never runs in this page
 * (ADR 0225).
 *
 * The renderer is `@silurus/ooxml` — a young library, a WebAssembly parser and a canvas painter fed
 * by files from anywhere, mail attachments from strangers included — so it runs where a mistake in it
 * cannot reach anything: the shell's sandbox, a frame with `sandbox="allow-scripts"` and no
 * `allow-same-origin`, carrying a policy with no network in it. It holds no cookie, no token and no
 * storage, cannot touch this page, and cannot ask the server for anything. A mail's frame is the
 * same idea for markup; this is the version for *code*, which is why it is a page of its own rather
 * than a `srcdoc` (see `public/sandbox/frame.html`).
 *
 * ## The conversation
 *
 * The frame says `note:sandbox-ready`; this answers with the format's bundle and a port; the bundle
 * says `booted` over the port and is sent the file and the parser; it says `shown` or `failed`. The
 * port is how both ends know who they are talking to — the frame's origin is opaque, so the first
 * message cannot be addressed to anything better than `"*"`, and it carries no bytes.
 *
 * ## What it is not given
 *
 * **Keys.** The mail frame hands the shell's shortcuts back out (`forwardFrameKeys`), and it can only
 * because it reads `isTrusted` off the real event in a document this page can see into. Here it
 * cannot see in, so anything the frame said had been pressed would be the frame's word — and a frame
 * that can type the shell's shortcuts is the hole forwarding was careful not to open. While focus is
 * in the document, the document has the keyboard.
 */
const props = defineProps<{ ctx: ContainerContext; bytes: ArrayBuffer; format: OfficeFormat; filename: string }>();
const emit = defineEmits<{ failed: [message: string] }>();

const bundles: Record<OfficeFormat, { script: string; parser: string }> = {
    docx: { script: docxFrame, parser: docxParser },
    pptx: { script: pptxFrame, parser: pptxParser },
    xlsx: { script: xlsxFrame, parser: xlsxParser }
};

/**
 * How long the frame has to start. Generous, because the bundle is two megabytes and a phone on a
 * train is a phone on a train. What it actually catches is an app whose local server is older than
 * the sandbox and still forbids framing it — the frame then never speaks at all.
 */
const BOOT_MS = 20_000;

const frame = ref<HTMLIFrameElement>();
const shown = ref(false);
let port: MessagePort | undefined;
let booting: ReturnType<typeof setTimeout> | undefined;

function fail(message: string): void {
    clearTimeout(booting);
    emit("failed", message);
}

function onWindowMessage(event: MessageEvent<unknown>): void {
    const frameWindow = frame.value?.contentWindow;
    if (!frameWindow || event.source !== frameWindow || port) {
        return;
    }
    if ((event.data as { type?: unknown } | null)?.type !== "note:sandbox-ready") {
        return;
    }
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = onPortMessage;
    const script = new URL(bundles[props.format].script, location.href).href;
    frameWindow.postMessage({ type: "note:sandbox-load", script }, "*", [channel.port2]);
}

async function onPortMessage(event: MessageEvent<unknown>): Promise<void> {
    const data = event.data as { type?: unknown; message?: unknown } | null;
    switch (data?.type) {
        case "booted": {
            clearTimeout(booting);
            let parser: ArrayBuffer;
            try {
                parser = await parserBytes(props.format);
            } catch {
                fail("The viewer could not be loaded.");
                return;
            }
            // Copies, transferred: the frame owns what it is sent, and this view keeps the file.
            const bytes = props.bytes.slice(0);
            const dark = props.ctx.platform.theme.value === "dark";
            port?.postMessage({ type: "open", bytes, wasm: parser, dark, background: desk(dark) }, [bytes, parser]);
            return;
        }
        case "shown":
            shown.value = true;
            return;
        case "failed":
            // Shown as text and cut short: it is the one thing the frame can say.
            fail(typeof data.message === "string" ? data.message.slice(0, 200) : "This file could not be previewed.");
    }
}

/**
 * What the pages lie on, as a colour the frame paints behind them.
 *
 * In dark mode, the pane's own `--background`, read off the shell rather than restated: the frame
 * cannot see the shell's tokens, and a near-black of its own (`#1c1c1f`) was a neutral grey beside
 * the theme's blue-black — a panel a shade off from everything around it (reported 2026-10-08). The
 * slides are light enough to stand out from it on their own. In light mode a grey desk is kept,
 * because white slides on a white pane would have nothing but their shadow to tell them apart.
 */
function desk(dark: boolean): string {
    const token = frame.value ? getComputedStyle(frame.value).getPropertyValue("--background").trim() : "";
    return dark ? token || "#1c1c1f" : "#ececee";
}

/** The format's parser, read once per page and copied for each frame. */
const parsers = new Map<OfficeFormat, Promise<ArrayBuffer>>();
async function parserBytes(format: OfficeFormat): Promise<ArrayBuffer> {
    let loading = parsers.get(format);
    if (!loading) {
        loading = fetch(bundles[format].parser).then((response) => {
            if (!response.ok) {
                throw new Error(`the parser answered ${response.status}`);
            }
            return response.arrayBuffer();
        });
        loading.catch(() => parsers.delete(format));
        parsers.set(format, loading);
    }
    return (await loading).slice(0);
}

onMounted(() => {
    window.addEventListener("message", onWindowMessage);
    booting = setTimeout(() => fail("The preview could not start in this version of the app."), BOOT_MS);
});

onBeforeUnmount(() => {
    window.removeEventListener("message", onWindowMessage);
    clearTimeout(booting);
    port?.close();
});
</script>

<template>
    <div class="relative flex min-h-0 flex-1 flex-col" data-testid="office-viewer" :data-format="format">
        <p
            v-if="!shown"
            class="absolute inset-0 grid place-items-center text-[0.875rem] text-muted-foreground select-none"
        >
            Loading…
        </p>
        <!-- Exactly `allow-scripts`. Adding `allow-same-origin` beside it would hand the frame this
             origin and with it the means to take its own sandbox off (ADR 0225). -->
        <iframe
            ref="frame"
            src="/sandbox/frame.html"
            sandbox="allow-scripts"
            referrerpolicy="no-referrer"
            :title="filename"
            class="min-h-0 w-full flex-1 rounded-lg border-0 [:host([data-phone])_&]:rounded-none"
            :class="shown ? '' : 'opacity-0'"
            data-testid="office-frame"
        ></iframe>
    </div>
</template>
