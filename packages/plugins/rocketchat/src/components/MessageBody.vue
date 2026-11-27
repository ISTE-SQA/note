<script setup lang="ts">
import { maybeContainer } from "@note/plugin-api";
import type { ContainerContext } from "@note/plugin-api";
import type { Container, RenderMode } from "@note/protocol";
import { EmbedHost, MarkdownView, exportSources, type MentionRenderer } from "@note/editor-document";
import InvitationCard from "./InvitationCard.vue";
import MessageBlocks from "./MessageBlocks.vue";
import type { UiBlock } from "../lib/uikit";
import { useCustomEmoji } from "../lib/custom-emoji";
import { pictureLabel, type BlockPicture, type ChatPicture } from "../lib/pictures";
import { ImageOff } from "@lucide/vue";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";

/**
 * One message's text and whatever it carried.
 *
 * The text arrives as a prop rather than being fetched here: the conversation reads every message it
 * is about to draw *before* drawing any of them, so a room opens as a room rather than as fifty lines
 * appearing one at a time. It is the markdown the mirror wrote, rendered by the platform's read-only
 * renderer, so a chat message looks like every other piece of text here and can be quoted into a
 * document by copying it.
 *
 * A file is a File container, so it is opened by the file plugin, which is where the questions about
 * previews and about what is safe to show already have answers (§3.4). **A picture is shown**, not
 * listed: an image posted in a chat is the message, and a row saying `screenshot.png` in a chat
 * client is a client that has forgotten what it is for. The bytes come from the platform's own origin
 * like every other image here, which is what makes showing them possible at all under `img-src 'self'`.
 */
const props = defineProps<{
    ctx: ContainerContext;
    container: Container;
    /** The message's markdown, already read by the conversation. */
    body: string;
    /** Whether the mirror stored an upload under this message. Almost never true, and cheap to ask. */
    hasFile: boolean;
    /** The server's people by handle, so an `@anna` in the text is drawn as Anna and opens her card. */
    people?: ReadonlyMap<string, { containerId: string; name?: string }>;
    /**
     * What an app drew in the message (ADR 0230). When there are any, the body — which is the text
     * and what the blocks say, for search — gives way to the blocks alone, and the message's own text
     * is not drawn at all. That is RocketChat's rule (`RoomMessageContent`: the text only when
     * `!blocks?.length`), and apps rely on it: the Poll app puts its question in `msg` **and** in its
     * first section, for notifications and the room's preview, so drawing both said it twice.
     */
    blocks?: UiBlock[];
    /** Drawn where an app's buttons should not be pressed. */
    still?: boolean;
    /**
     * Pictures the message shows from a URL — a Giphy GIF, a linked picture (`pictures.ts`). The
     * mirror files each one under the message; this is what says which files those are, what they
     * are called and how big, and what to link to when one could not be kept.
     */
    pictures?: ChatPicture[];
}>();

const emit = defineEmits<{
    /** A picture has finished loading and the message is therefore its final height. */
    shown: [];
    /**
     * The quoted message below was clicked, and the reader wants to be taken to it.
     *
     * Handled by whoever put this body on screen rather than here, because "take me there" means
     * different things in the two places a message is drawn: in a transcript it is a scroll to a row
     * that is already loaded, and in a single-message view there is no transcript to scroll.
     */
    jump: [containerId: string];
    /** A mention was clicked: whoever drew this puts the person's card beside it. */
    person: [{ containerId: string; anchor: { x: number; y: number; width: number; height: number } }];
}>();

/**
 * `@anna` drawn as **Anna Berg**, and a click on it is a click on her face: the same card. A handle
 * the people folder does not hold stays the text it was — the mirror has not met them yet, and a name
 * made up from the handle would be a guess.
 */
const mention = computed<MentionRenderer | undefined>(() => {
    const people = props.people;
    if (!people || people.size === 0) {
        return undefined;
    }
    return {
        name: (username) => {
            const person = people.get(username);
            return person ? person.name || `@${username}` : undefined;
        },
        open: (username, anchor) => {
            const person = people.get(username);
            if (!person) {
                return;
            }
            const box = anchor.getBoundingClientRect();
            emit("person", {
                containerId: person.containerId,
                anchor: { x: box.x, y: box.y, width: box.width, height: box.height }
            });
        }
    };
});

interface Attachment {
    container: Container;
    blobId: string;
    filename: string;
    contentType: string;
    /** The platform's URL for the bytes, for an `<img>`. Empty for anything that is not a picture. */
    imageUrl: string;
    /** The address a picture was fetched from (`pictures.ts`); empty for an upload. */
    remoteUrl: string;
    /** The picture's size as the mirror read it from the bytes, when it did. */
    width?: number;
    height?: number;
}

/**
 * The server's custom emoji, drawn where their shortcodes are (`custom-emoji.ts`). Undefined for a
 * server with none, so the renderer does not look for colons in every message of every room.
 */
const customEmoji = useCustomEmoji();
const emojiPicture = computed(() => {
    const set = customEmoji.value;
    return set.list.length > 0 ? (name: string) => set.url(name) : undefined;
});

const files = shallowRef<Attachment[]>([]);
const ready = ref(false);

/**
 * An `.ics` on a message is an invitation, and an invitation is an appointment rather than a file.
 *
 * The bytes are read here — one small attachment, and only when there is one — and handed to the card,
 * which asks the calendar what they are. While it is drawing the event, the file pill for that same
 * attachment is left out: two rows saying the same thing, one of them called `invite.ics`, is the
 * client forgetting what it is showing.
 */
const invitations = shallowRef<{ container: Container; ics: string }[]>([]);
const drawnAsEvent = ref<Record<string, boolean>>({});

/**
 * An attachment that is the **export of something in here**, drawn as that thing (§7.7).
 *
 * A diagram put into a message leaves as a picture, because a chat server has nowhere to put a
 * container. Inside Note the message should still hold the diagram — live, so it is the current one —
 * and the picture is what the *recipient* got. Nothing in the text says so: the file that came back
 * through the mirror is byte-for-byte what was sent, so it is the same blob, and the blob knows what
 * it was rendered from (`exportSources`). That survives every mirror pass and every client that
 * rewrites message text, which a marker in the words would not.
 *
 * `fileId → containerId`, so the pill for that file can be left out: the thing itself is above it.
 */
const sources = ref<Map<string, string>>(new Map());

/**
 * Whether the message text points at a container **that is still there**.
 *
 * The link is what the renderer draws as the event (`nodes.ts`), so when it resolves there is nothing
 * for the invitation card or for the exported `.ics` to add — the same appointment three times. When
 * it does *not* resolve, both come back: an event somebody deleted leaves a message that still
 * carried a real invitation, and the file is the last honest copy of it.
 */
const linkedContainers = computed(() => [
    ...new Set([...props.body.matchAll(/\/c\/([0-9a-f]{8}-[0-9a-f-]{27})/gi)].map((match) => match[1]))
]);
const linksAContainer = ref(false);
/** Until this is true, nothing decides anything: the answer is one request away and worth waiting for. */
const linksChecked = ref(false);

/**
 * Asked through the batch route, which answers **absent** by leaving an id out and **could not answer**
 * by failing — two different things `get(...).catch(() => false)` made one. A timeout or an offline
 * minute was taken for a deleted event, and the invitation card and the `.ics` were drawn beside the
 * event the link had already drawn. A failure decides nothing: neither is drawn, and it is asked again.
 */
let linkRetry: ReturnType<typeof setTimeout> | undefined;
let linkFailures = 0;

async function checkLinks(): Promise<void> {
    clearTimeout(linkRetry);
    const ids = linkedContainers.value;
    let found: Map<string, Container>;
    try {
        found = await props.ctx.containers.many(ids);
    } catch (error) {
        linksChecked.value = false;
        linkFailures += 1;
        props.ctx.log.debug("could not check the links in a message", { error: String(error) });
        if (linkFailures <= 5) {
            linkRetry = setTimeout(() => void checkLinks(), Math.min(30_000, 1000 * 2 ** linkFailures));
        }
        return;
    }
    if (ids !== linkedContainers.value) {
        return;
    }
    linkFailures = 0;
    linksAContainer.value = ids.some((id) => found.has(id));
    linksChecked.value = true;
}

function isInvitation(file: Attachment): boolean {
    return file.contentType.toLowerCase().startsWith("text/calendar") || file.filename.toLowerCase().endsWith(".ics");
}

const hasBlocks = computed(() => (props.blocks?.length ?? 0) > 0);
/** The words drawn as markdown: the body, or nothing for a message with blocks, which draw themselves. */
const said = computed(() => (hasBlocks.value ? "" : props.body));

/** The image blocks' addresses: those pictures are drawn inside the blocks, not under them. */
const blockImages = computed(
    () =>
        new Set(
            (props.blocks ?? []).flatMap((block) => (block.type === "image" && block.imageUrl ? [block.imageUrl] : []))
        )
);
/** Each fetched picture by the address it came from. */
const fetched = computed(
    () => new Map(files.value.filter((file) => file.remoteUrl && file.imageUrl).map((file) => [file.remoteUrl, file]))
);
/**
 * The files drawn under the message: all of them but the pictures an image block draws in its place.
 * Left out rather than hidden, so the room's gallery (`preview`) does not hold the same picture twice.
 */
const listedFiles = computed(() =>
    files.value.filter((file) => !(file.remoteUrl && blockImages.value.has(file.remoteUrl)))
);
/** What the blocks draw in place of their image cards. */
const blockPictures = computed(() => {
    const found = new Map<string, BlockPicture>();
    for (const url of blockImages.value) {
        const file = fetched.value.get(url);
        if (file) {
            const shape = shapeFor(file);
            found.set(url, {
                src: file.imageUrl,
                containerId: file.container.id,
                ...(shape ? { width: shape.w, height: shape.h } : {})
            });
        }
    }
    return found;
});
/**
 * A message that is nothing but the address of the picture drawn under it — a GIF pasted as a link —
 * says it once: the picture, not the URL above it. Anything else around the link keeps the words.
 */
const onlyThePicture = computed(() => {
    const words = said.value.trim().replace(/^<(.*)>$/, "$1");
    return words.length > 0 && fetched.value.has(words);
});
const hasText = computed(() => said.value.trim().length > 0 && !onlyThePicture.value);
/**
 * The pictures that could not be kept — gone, too heavy, not a picture after all — once the files are
 * read, and only those the words do not already link to: a link to where it is, so the message still
 * says what it carried.
 */
const missingPictures = computed(() =>
    ready.value && !loadingFiles.value
        ? (props.pictures ?? []).filter(
              (picture) =>
                  !fetched.value.has(picture.url) &&
                  !blockImages.value.has(picture.url) &&
                  !said.value.includes(picture.url)
          )
        : []
);
/**
 * Whether the mirror may still be fetching this message's pictures: it files the message first and
 * its pictures a moment after. Until then a missing one is a box of its own shape rather than the
 * could-not-keep card, which would flash up and be replaced.
 */
const fetching = computed(() => Date.now() - Date.parse(props.container.createdAt) < 60_000);

/** Where a missing picture's link goes: the address itself, made absolute only when it already is. */
function linkOf(picture: ChatPicture): string | undefined {
    return /^https?:\/\//i.test(picture.url) ? picture.url : undefined;
}
/** A fetched picture's title, from the message — Giphy's `/giphy cats` — when it had one. */
function titleOf(file: Attachment): string {
    return (props.pictures ?? []).find((picture) => picture.url === file.remoteUrl)?.title ?? "";
}

/**
 * Is this embed a quote of a message from **this same conversation**?
 *
 * The one question that decides how a quote is drawn (ADR 0032). Every message the mirror writes is a
 * child of its room, so "the same chat" is one comparison of parents — and the answer being no is the
 * ordinary case, not a failure: a message may quote a document, a drawing, or a message from another
 * room, and every one of those still wants the shell's caption naming where it came from.
 */
async function quotesThisRoom(containerId: string, element: HTMLElement): Promise<boolean> {
    // A quote of something the reader may not open is an ordinary state of a shared room, and
    // `maybeContainer` is how that is asked without a 404 (ADR 0059).
    // A lookup that failed is not an answer either way; the quote is drawn as an ordinary embed, with
    // the shell's caption, which is what it is for anything not known to be from this room.
    const target = await maybeContainer(props.ctx.containers, containerId).catch(() => undefined);
    if (target?.type === "rocketchat-message") {
        // Any quoted message, from this room or another: a line of speech rather than a page, so
        // the card is sized to what it says (`style.css`) instead of the embed measure.
        element.dataset.chatMessageEmbed = "";
    }
    if (!props.container.parentId) {
        return false;
    }
    return target?.type === "rocketchat-message" && target.parentId === props.container.parentId;
}

/**
 * Whether a click landed on something *inside* the quoted message rather than on the quote itself.
 *
 * The embed is a shadow host, so a click on a picture or a reaction three roots down arrives here
 * retargeted onto the host and is indistinguishable from a click on the card — unless the composed
 * path is read, which is the one view of the event that still has the real target in it. Without this
 * check, opening a screenshot somebody quoted would scroll the transcript away from it instead.
 */
function fromInsideTheQuote(event: Event, host: HTMLElement): boolean {
    for (const step of event.composedPath()) {
        if (step === host) {
            return false;
        }
        if (step instanceof HTMLElement && step.matches("a, button, input, select, textarea, [role='button']")) {
            return true;
        }
    }
    return false;
}

/**
 * Mounting one embed, and — for a quote of a message from this room — making the card the way back.
 *
 * The listeners are attached to the element the renderer handed over, which is the only part of an
 * embed a host owns: everything below it is in a shadow root of its own and is deliberately out of
 * reach. So the click lives here, and the disposer takes it away again with the mount.
 */
async function embed(
    containerId: string,
    element: HTMLElement,
    options?: { mode?: RenderMode; readonly?: boolean }
): Promise<() => void> {
    if (!(await quotesThisRoom(containerId, element))) {
        return props.ctx.ui.embed(containerId, element, { ...options, within: props.container.id });
    }

    const go = (event: Event): void => {
        if (fromInsideTheQuote(event, element)) {
            return;
        }
        event.preventDefault();
        emit("jump", containerId);
    };
    const byKey = (event: KeyboardEvent): void => {
        if (event.key === "Enter" || event.key === " ") {
            go(event);
        }
    };
    // The id it quotes, not a bare flag: the stylesheet only needs the attribute to exist, and saying
    // *what* is quoted costs nothing and makes the card legible from outside — to a probe, and to
    // anybody reading the DOM to work out why a click went where it did.
    element.dataset.chatQuote = containerId;
    element.setAttribute("role", "button");
    element.setAttribute("aria-label", "Go to the quoted message");
    element.tabIndex = 0;
    element.addEventListener("click", go);
    element.addEventListener("keydown", byKey);

    const dispose = await props.ctx.ui.embed(containerId, element, {
        ...options,
        caption: false,
        within: props.container.id
    });
    return () => {
        element.removeEventListener("click", go);
        element.removeEventListener("keydown", byKey);
        dispose();
    };
}

/**
 * Opening a picture — and, beside it, every other picture **in the room**.
 *
 * Clicking one used to open the *file container* in a tab, which is a detour: what somebody clicking a
 * screenshot in a chat wants is the screenshot, bigger. The file is still one press away; that is what
 * `containerId` is for.
 *
 * The gallery is gathered from the DOM rather than from this component's own list, and that is the
 * whole point of doing it here. A message knows only what *it* carried, so a room where every message
 * has one screenshot in it — which is what a room looks like — gave the viewer a gallery of one and no
 * arrows at all. What somebody means by "the next picture" in a chat is the next one in the
 * conversation. Every message's pictures are rendered into the same shadow root, so the clicked
 * element's root, read in document order, *is* the conversation.
 */
function preview(event: MouseEvent, containerId: string): void {
    const root = (event.currentTarget as Element).getRootNode() as Document | ShadowRoot;
    const pictures = [...root.querySelectorAll<HTMLImageElement>("img[data-slot=chat-image]")].map((image) => ({
        src: image.currentSrc || image.src,
        alt: image.alt,
        caption: image.alt,
        containerId: image.dataset.containerId
    }));
    const index = pictures.findIndex((picture) => picture.containerId === containerId);
    if (pictures.length === 0) {
        // Nothing found in the DOM — a render this component cannot see into. The one that was
        // clicked is still an answer, and a viewer with one picture in it beats no viewer.
        const file = files.value.find((entry) => entry.container.id === containerId);
        if (file) {
            props.ctx.ui.previewImage({
                src: file.imageUrl,
                alt: file.filename,
                caption: file.filename,
                containerId
            });
        }
        return;
    }
    props.ctx.ui.previewImage(pictures, { index: Math.max(index, 0) });
}

/**
 * Each picture's shape, learnt when it arrives, and handed to CSS as `--w` and `--h`.
 *
 * The frame around a picture has to be the size of the picture, and a picture capped in *both*
 * directions cannot be sized from the stylesheet alone: the browser works out how wide a box around an
 * image must be from the image's own width and its height cap separately, and when the width cap is the
 * one that binds the box comes out wider than the picture inside it. That is what a chat message with a
 * wide screenshot in it looked like — a bordered box with the picture in the left of it and a strip of
 * empty room down the right. With the shape in hand the cap is one expression (`style.css`), the frame
 * is exactly the picture, and nothing is ever stretched to fill it.
 */
const shapes = ref<Record<string, { w: number; h: number }>>({});

/**
 * A picture's shape: what it measured once loaded, else what the mirror read from its bytes, else what
 * the message claimed for it (Giphy says). Known before the bytes arrive is what keeps the transcript
 * from jumping when a GIF loads.
 */
function shapeFor(file: Attachment): { w: number; h: number } | undefined {
    const measured = shapes.value[file.container.id];
    if (measured) {
        return measured;
    }
    if (file.width && file.height) {
        return { w: file.width, h: file.height };
    }
    const claimed = file.remoteUrl ? props.pictures?.find((picture) => picture.url === file.remoteUrl) : undefined;
    return claimed?.width && claimed.height ? { w: claimed.width, h: claimed.height } : undefined;
}

/** The picture's shape as custom properties, or nothing at all until it has one. */
function shapeOf(file: Attachment): Record<string, string> {
    const shape = shapeFor(file);
    return shape ? { "--w": String(shape.w), "--h": String(shape.h) } : {};
}

function measure(id: string, event: Event): void {
    const image = event.target as HTMLImageElement;
    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
        shapes.value[id] = { w: image.naturalWidth, h: image.naturalHeight };
    }
    emit("shown");
}

function describe(container: Container): Attachment {
    const config = (container.config as Record<string, unknown> | null) ?? {};
    const blobId = typeof config.blobId === "string" ? config.blobId : "";
    const contentType = typeof config.contentType === "string" ? config.contentType : "";
    const size = (value: unknown): number | undefined =>
        typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
    return {
        remoteUrl: typeof config.remoteUrl === "string" ? config.remoteUrl : "",
        width: size(config.width),
        height: size(config.height),
        container,
        blobId,
        filename: typeof config.filename === "string" ? config.filename : container.title,
        contentType,
        imageUrl: blobId && contentType.startsWith("image/") ? props.ctx.blobs.contentUrl(blobId, container.id) : ""
    };
}

// Watched rather than read once: the single-message view fetches the text and hands it down *after*
// this is mounted, so a check that ran on mount asked its question of an empty string and answered
// "no links here" — which put the invitation card back beside the event the link had already drawn.
watch(
    linkedContainers,
    (ids) => {
        if (ids.length > 0) {
            void checkLinks();
        } else {
            linksChecked.value = true;
        }
    },
    { immediate: true }
);

/**
 * Still finding out what this message carried — its files, what they were exported from, whether an
 * invitation is in them. Said on the element as `data-chat-pending`, which is what the transcript
 * waits for before it shows a message (`lib/settle.ts`): each of these answers changes the height.
 */
const loadingFiles = ref(false);
const pending = computed(() => loadingFiles.value || (linkedContainers.value.length > 0 && !linksChecked.value));

async function loadFiles(): Promise<void> {
    loadingFiles.value = true;
    try {
        await readFiles();
    } finally {
        loadingFiles.value = false;
    }
}

async function readFiles(): Promise<void> {
    // Answered by this machine's copy where it holds the listing (ADR 0135). This listing holds the
    // whole first page of a room back while it settles, so on the desktop it was a network round trip
    // in front of messages that were already on disk. A file arriving later is a change, below.
    const children = await props.ctx.containers.children(props.container.id, { limit: 20 });
    files.value = children.items.filter((child) => child.type === "file").map(describe);
    ready.value = true;

    // Before the invitation bytes, because it decides what is drawn rather than what is offered, and
    // it is one request per file against the platform's own index.
    //
    // A source that is one of this message's own files is not an export: it is the file answering for
    // itself. The platform never says that, but the desktop's offline copy did — it named whichever
    // container *listed* the blob — and a received PDF was drawn as an embed of itself, behind the
    // "not marked safe" gate, until the app was restarted online.
    const own = new Set(files.value.map((file) => file.container.id));
    const exported = await exportSources(
        props.ctx,
        files.value.map((file) => ({ id: file.container.id, blobId: file.blobId }))
    );
    sources.value = new Map([...exported].filter(([, sourceId]) => !own.has(sourceId)));

    const found: { container: Container; ics: string }[] = [];
    for (const file of files.value.filter(isInvitation)) {
        if (!file.blobId) {
            continue;
        }
        try {
            const bytes = await props.ctx.blobs.bytes(file.blobId, file.container.id);
            found.push({ container: file.container, ics: new TextDecoder().decode(bytes) });
        } catch (error) {
            props.ctx.log.debug("could not read an invitation on a message", { error: String(error) });
        }
    }
    invitations.value = found;
}

let unsubscribe: (() => void) | undefined;

onMounted(() => {
    if (!props.hasFile) {
        // The overwhelming majority of messages. `hasFile` is on the container the mirror wrote, so
        // asking is free — and a transcript that listed every message's children would make one
        // request per line to learn that there is nothing under it.
        ready.value = true;
        return;
    }
    followFiles();
});

/**
 * A message that **gains** a file after it was drawn: a picture link RocketChat read after the save,
 * which the mirror attaches on the update. The row is reused, so reading `hasFile` once at mount left
 * the picture out until the room was opened again (2026-11-27).
 */
watch(
    () => props.hasFile,
    (has, had) => {
        if (has && !had && !unsubscribe) {
            followFiles();
        }
    }
);

/** Lists the message's files now and again whenever something under it appears or goes. */
function followFiles(): void {
    void loadFiles();
    // The mirror writes the message first and its file after the download, so a message drawn in
    // between listed no children and showed no attachment until it was drawn again.
    unsubscribe = props.ctx.containers.onChanged((event) => {
        // Drawn from containers, not from their text: a document settling is nothing to redraw (ADR 0135).
        if (event.change === "content") {
            return;
        }
        if (event.parentId === props.container.id) {
            void loadFiles();
        }
    });
}

onBeforeUnmount(() => {
    unsubscribe?.();
    clearTimeout(linkRetry);
});
</script>

<template>
    <div class="chat-body pt-[0.05rem]" :data-chat-pending="pending || undefined">
        <!-- `embed` is what turns a link to a container in this instance into that container: an
             invitation carries a link to its event beside the exported `.ics` (ADR 0025), and a
             message that drew the URL instead would have forgotten what it sent. -->
        <MarkdownView v-if="hasText" :source="said" :embed="embed" :mention="mention" :custom-emoji="emojiPicture" />
        <MessageBlocks
            v-if="hasBlocks"
            :ctx="ctx"
            :container="container"
            :blocks="blocks!"
            :mention="mention"
            :still="still"
            :pictures="blockPictures"
            @preview="preview"
            @shown="emit('shown')"
        />
        <!-- Everything sent from here that had to leave as a file: drawn as what it was made from.
             The picture is still under the message for anybody it was sent to; in here it would be a
             flat copy of a thing this instance holds. -->
        <EmbedHost
            v-for="[fileId, sourceId] in sources"
            :key="fileId"
            class="mt-[0.35rem]"
            :container-id="sourceId"
            mode="embed"
            :render="embed"
        />
        <InvitationCard
            v-for="invitation in linksChecked && !linksAContainer ? invitations : []"
            :key="invitation.container.id"
            :ctx="ctx"
            :ics="invitation.ics"
            @resolved="drawnAsEvent[invitation.container.id] = $event"
        />
        <ul v-if="listedFiles.length > 0" class="mt-[0.35rem] flex list-none flex-wrap gap-[0.4rem] p-0">
            <!-- The `.ics` is the *export* of the event above it (ADR 0025). Once the event itself is
                 drawn there is nothing for a second row to add: it is the same appointment, named
                 after the file format it left the building in. -->
            <li
                v-for="file in listedFiles"
                v-show="
                    !drawnAsEvent[file.container.id] &&
                    !sources.has(file.container.id) &&
                    !(isInvitation(file) && (linksAContainer || !linksChecked))
                "
                :key="file.container.id"
                :data-testid="isInvitation(file) ? 'chat-invitation-file' : undefined"
            >
                <!-- A picture from elsewhere says what it was called — Giphy's search — as RocketChat
                     draws it, above the picture. An upload's file name is not worth a line. -->
                <p v-if="file.imageUrl && titleOf(file)" class="m-0 mb-[0.2rem] text-[0.8125rem] text-muted-foreground">
                    {{ titleOf(file) }}
                </p>
                <button
                    v-if="file.imageUrl"
                    class="chat-picture block cursor-zoom-in overflow-hidden rounded-lg border border-border bg-none p-0"
                    type="button"
                    :style="shapeOf(file)"
                    :aria-label="`Show ${titleOf(file) || file.filename}`"
                    :data-remote="file.remoteUrl ? '' : undefined"
                    @click="preview($event, file.container.id)"
                >
                    <!-- `data-slot` so the whole room's pictures can be collected by one query, and
                         `data-container-id` so the one that was clicked can be found among them.
                         `width`/`height` reserve the box before a GIF's bytes arrive. -->
                    <img
                        :src="file.imageUrl"
                        :alt="titleOf(file) || file.filename"
                        :width="shapeFor(file)?.w"
                        :height="shapeFor(file)?.h"
                        data-slot="chat-image"
                        :data-container-id="file.container.id"
                        @load="measure(file.container.id, $event)"
                        @error="emit('shown')"
                    />
                </button>
                <button
                    v-else
                    class="inline-flex cursor-pointer items-center gap-[0.35rem] rounded-full border border-border bg-background px-[0.55rem] py-[0.2rem] text-[0.8125rem] hover:bg-accent hover:text-accent-foreground"
                    type="button"
                    @click="ctx.ui.open(file.container.id, { exact: true })"
                >
                    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                        <path
                            d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                    {{ file.filename }}
                </button>
            </li>
        </ul>
        <!-- A picture still on its way: its own shape, reserved, so it lands without moving anything. -->
        <div
            v-for="picture in fetching ? missingPictures : []"
            :key="`wait-${picture.url}`"
            class="chat-picture mt-[0.35rem] animate-pulse rounded-lg bg-muted"
            :style="{
                ...(picture.width && picture.height
                    ? { '--w': String(picture.width), '--h': String(picture.height) }
                    : {}),
                aspectRatio: picture.width && picture.height ? `${picture.width} / ${picture.height}` : '4 / 3'
            }"
            data-testid="chat-picture-waiting"
        />
        <!-- A picture the mirror could not keep: where it was, for a person to choose to go there. -->
        <div
            v-for="picture in fetching ? [] : missingPictures"
            :key="picture.url"
            class="mt-[0.35rem] flex max-w-[28rem] items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-[0.8125rem] text-muted-foreground"
            data-testid="chat-picture-missing"
        >
            <ImageOff class="size-4 shrink-0" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{{ pictureLabel(picture) }}</span>
            <a
                v-if="linkOf(picture)"
                class="shrink-0 text-primary hover:underline"
                :href="linkOf(picture)"
                target="_blank"
                rel="noopener noreferrer"
                >Open</a
            >
        </div>
    </div>
</template>
