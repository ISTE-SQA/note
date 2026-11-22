/**
 * What a RocketChat **app** puts in a message: UIKit blocks (ADR 0230).
 *
 * A poll, a stand-up bot, an approval — anything posted through the Apps-Engine — is an ordinary
 * message with a `blocks` array beside its `msg`, in a JSON vocabulary modelled on Slack's Block Kit:
 * `section`, `actions`, `context`, `divider`, and the buttons and menus inside them. RocketChat's own
 * client draws them; the app never sends markup, so neither does anything here. That is the property
 * this whole file rests on: **blocks are data, read through a whitelist**, and nothing an app writes
 * reaches the page as HTML. Text is `plain_text` (drawn as text) or `mrkdwn` (RocketChat's markdown,
 * drawn by the same renderer as every message).
 *
 * Shared by both halves for the reason `preview.ts` is: the service reads RocketChat's messages through
 * {@link readBlocks} before it stores them, and the browser reads the stored copy through the same
 * function, so a row written by an older mirror — or by anything else — cannot hand the renderer a
 * shape it was never written for.
 *
 * Pressing a button is not done here. The browser cannot reach RocketChat (D4), so a press is an RPC to
 * the service, which checks the press against the blocks it stored ({@link findAction}) and makes the
 * call as the account (`RocketChatSource.interact`).
 */

/** A piece of text in a block. `mrkdwn` is RocketChat's markdown; `plain_text` is drawn as it is. */
export interface UiText {
    type: "plain_text" | "mrkdwn";
    text: string;
}

/** One choice in an overflow menu or a select. */
export interface UiOption {
    text: UiText;
    value: string;
}

/**
 * Where a press goes: the app that drew the element, and the two names it will be told about.
 *
 * `appId` is per **block**, not per message — RocketChat stamps every block an app writes — and it is
 * the path segment of `/api/apps/ui.interaction/:appId`. An element with no app behind it is drawn and
 * cannot be pressed: there is nobody to tell.
 */
export interface UiTarget {
    appId: string;
    blockId: string;
    actionId: string;
}

export type UiButtonStyle = "primary" | "secondary" | "danger" | "success" | "warning";

export interface UiButton extends UiTarget {
    type: "button";
    text: UiText;
    value?: string;
    style?: UiButtonStyle;
    /** A link button: opens this as well as telling the app. Only `http(s)`; anything else is dropped. */
    url?: string;
}

/** The `…` menu: a list of choices, each of which is a press with its own value. */
export interface UiOverflow extends UiTarget {
    type: "overflow";
    options: UiOption[];
}

/** A one-of-many choice, drawn as a menu that names what is chosen. */
export interface UiSelect extends UiTarget {
    type: "static_select";
    options: UiOption[];
    placeholder?: UiText;
    initialValue?: string;
}

/**
 * A picture by URL. **Never loaded**: plugin code is held to `img-src 'self'` (D4), and a picture on
 * an app's server is a request to somebody else's host every time the room is drawn. Its alt text is
 * what is shown, which is what it is there for.
 */
export interface UiImage {
    type: "image";
    imageUrl: string;
    altText: string;
}

/**
 * Something an app drew that this renderer does not draw — a date picker, a multi-select, a call card.
 * Kept as its kind and whatever words it had, so the row can say there is more to it than is shown
 * rather than silently showing less.
 */
export interface UiUnsupported {
    type: "unsupported";
    kind: string;
    text: string;
}

export type UiElement = UiButton | UiOverflow | UiSelect | UiImage | UiUnsupported;

export type UiBlock =
    | { type: "section"; text?: UiText; fields: UiText[]; accessory?: UiElement }
    | { type: "actions"; elements: UiElement[] }
    | { type: "context"; elements: (UiText | UiImage)[] }
    | { type: "divider" }
    | { type: "image"; imageUrl: string; altText: string; title?: UiText }
    | { type: "callout"; variant: "info" | "success" | "warning" | "danger"; title?: UiText; text: UiText }
    | UiUnsupported;

/**
 * How large a message's blocks may be, as stored JSON, before they are not stored at all.
 *
 * They live in the message's configuration, which is rewritten whole every time the app updates the
 * message — a poll is rewritten on every vote. ADR 0110 is fine with a value that is rewritten and
 * does not grow, and a poll's blocks grow only with the number of people in the room; this is the
 * ceiling on that. Past it the blocks are dropped and the message keeps its words (`blocksText`, in
 * the body), which is a message that can be read and not pressed, rather than a configuration that
 * carries a novel on every vote.
 */
export const BLOCKS_LIMIT = 32_000;

/** No more than this many blocks, elements in a block, or options in a menu are kept. */
const MANY = 50;

/** The value as a plain object, or undefined for anything else — an array included. */
export function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** The value when it is a string, an empty string otherwise. */
export function str(value: unknown): string {
    return typeof value === "string" ? value : "";
}

/** The value when it is an array, capped at {@link MANY} entries; an empty array otherwise. */
export function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value.slice(0, MANY) : [];
}

/** A text object of the app's (`{ type, text }`), or undefined when it carries no text. */
export function readText(value: unknown): UiText | undefined {
    const raw = record(value);
    if (!raw) {
        return undefined;
    }
    const text = str(raw.text);
    if (!text) {
        return undefined;
    }
    return { type: raw.type === "mrkdwn" ? "mrkdwn" : "plain_text", text };
}

/** A menu's options, keeping only those with both a label and a value. */
export function readOptions(value: unknown): UiOption[] {
    return list(value).flatMap((entry) => {
        const raw = record(entry);
        const text = readText(raw?.text);
        const option = str(raw?.value);
        return text && option ? [{ text, value: option }] : [];
    });
}

/** An `http(s)` URL, or nothing. A `javascript:` link from an app is not a link this page will draw. */
function webUrl(value: unknown): string | undefined {
    const url = str(value);
    return /^https?:\/\//i.test(url) ? url : undefined;
}

const STYLES = new Set<UiButtonStyle>(["primary", "secondary", "danger", "success", "warning"]);

/** The press target of an element, falling back to the block it sits in, as RocketChat's client does. */
function readTarget(raw: Record<string, unknown>, block: { appId: string; blockId: string }): UiTarget {
    return {
        appId: str(raw.appId) || block.appId,
        blockId: str(raw.blockId) || block.blockId,
        actionId: str(raw.actionId)
    };
}

/** One interactive element of a block, read defensively; undefined for a kind this does not draw. */
export function readElement(value: unknown, block: { appId: string; blockId: string }): UiElement | undefined {
    const raw = record(value);
    if (!raw) {
        return undefined;
    }
    const type = str(raw.type);
    switch (type) {
        case "button": {
            const text = readText(raw.text);
            if (!text) {
                return undefined;
            }
            const style = str(raw.style) as UiButtonStyle;
            const url = webUrl(raw.url);
            const buttonValue = str(raw.value);
            return {
                type: "button",
                ...readTarget(raw, block),
                text,
                ...(buttonValue ? { value: buttonValue } : {}),
                ...(STYLES.has(style) ? { style } : {}),
                ...(url ? { url } : {})
            };
        }
        case "overflow":
            return { type: "overflow", ...readTarget(raw, block), options: readOptions(raw.options) };
        case "static_select": {
            const placeholder = readText(raw.placeholder);
            const initial = str(raw.initialValue);
            return {
                type: "static_select",
                ...readTarget(raw, block),
                options: readOptions(raw.options),
                ...(placeholder ? { placeholder } : {}),
                ...(initial ? { initialValue: initial } : {})
            };
        }
        case "image":
            return { type: "image", imageUrl: webUrl(raw.imageUrl) ?? "", altText: str(raw.altText) };
        case "plain_text":
        case "mrkdwn":
            // Only a context's elements are text, and a context reads them itself.
            return undefined;
        default:
            return { type: "unsupported", kind: type || "unknown", text: wordsIn(raw) };
    }
}

/** Whatever words an element we do not draw carried: its label, its placeholder, its options. */
export function wordsIn(raw: Record<string, unknown>): string {
    const said = [readText(raw.text), readText(raw.label), readText(raw.placeholder), readText(raw.title)]
        .filter((text): text is UiText => text !== undefined)
        .map((text) => text.text);
    return said.join(" — ");
}

/** A `section` block: its text, fields and accessory; undefined when it has none of the three. */
function readSection(raw: Record<string, unknown>, where: { appId: string; blockId: string }): UiBlock | undefined {
    const text = readText(raw.text);
    const fields = list(raw.fields).flatMap((field) => readText(field) ?? []);
    const accessory = readElement(raw.accessory, where);
    if (!text && fields.length === 0 && !accessory) {
        return undefined;
    }
    return { type: "section", ...(text ? { text } : {}), fields, ...(accessory ? { accessory } : {}) };
}

/** A `context` block: its text and image elements, in order; undefined when it has neither. */
function readContext(raw: Record<string, unknown>, where: { appId: string; blockId: string }): UiBlock | undefined {
    const elements = list(raw.elements).flatMap((element): (UiText | UiImage)[] => {
        const text = readText(element);
        if (text) {
            return [text];
        }
        const image = readElement(element, where);
        return image?.type === "image" ? [image] : [];
    });
    return elements.length > 0 ? { type: "context", elements } : undefined;
}

/** A `callout` block, its variant `info` unless it names another; undefined without text. */
function readCallout(raw: Record<string, unknown>): UiBlock | undefined {
    const text = readText(raw.text);
    if (!text) {
        return undefined;
    }
    const title = readText(raw.title);
    const variant = str(raw.variant);
    return {
        type: "callout",
        variant: variant === "success" || variant === "warning" || variant === "danger" ? variant : "info",
        ...(title ? { title } : {}),
        text
    };
}

/** One block of an app's message or view, read defensively; undefined for a kind this does not draw. */
export function readBlock(value: unknown): UiBlock | undefined {
    const raw = record(value);
    if (!raw) {
        return undefined;
    }
    const where = { appId: str(raw.appId), blockId: str(raw.blockId) };
    const type = str(raw.type);
    switch (type) {
        case "section":
            return readSection(raw, where);
        case "actions": {
            const elements = list(raw.elements).flatMap((element) => readElement(element, where) ?? []);
            return elements.length > 0 ? { type: "actions", elements } : undefined;
        }
        case "context":
            return readContext(raw, where);
        case "divider":
            return { type: "divider" };
        case "image": {
            const title = readText(raw.title);
            return {
                type: "image",
                imageUrl: webUrl(raw.imageUrl) ?? "",
                altText: str(raw.altText),
                ...(title ? { title } : {})
            };
        }
        case "callout":
            return readCallout(raw);
        default:
            return { type: "unsupported", kind: type || "unknown", text: wordsIn(raw) };
    }
}

/**
 * A message's blocks as this plugin draws them — anything it does not recognise reduced to a marker,
 * anything malformed dropped — or an empty list when there are none.
 *
 * Total: it never throws, whatever it is handed, because it reads both RocketChat's answer and a
 * stored configuration, and neither is a thing this code wrote the type of.
 */
export function readBlocks(value: unknown): UiBlock[] {
    return list(value).flatMap((block) => readBlock(block) ?? []);
}

/**
 * Whether these blocks fit in a message's configuration ({@link BLOCKS_LIMIT}). Measured on what is
 * stored — the read-back, not what RocketChat sent — since that is what every vote rewrites.
 */
export function blocksFit(blocks: readonly UiBlock[]): boolean {
    return JSON.stringify(blocks).length <= BLOCKS_LIMIT;
}

/**
 * What the blocks **say**, as RocketChat markdown: what is searched, what the agent reads, what a
 * room's preview and a message's title are made from when the app left `msg` empty — which most do.
 *
 * Words only. A button's label is not something the message says ("Vote", "Vote", "Vote"), and a
 * picture is its alt text. Blocks are separated as paragraphs; a context's pieces as one line.
 */
export function blocksText(blocks: readonly UiBlock[]): string {
    const paragraphs: string[] = [];
    for (const block of blocks) {
        switch (block.type) {
            case "section":
                paragraphs.push(
                    ...[block.text, ...block.fields].filter((text) => text !== undefined).map((text) => text.text)
                );
                break;
            case "context":
                paragraphs.push(
                    block.elements
                        .map((element) => (element.type === "image" ? element.altText : element.text))
                        .filter((text) => text.trim())
                        .join(" · ")
                );
                break;
            case "image":
                paragraphs.push(block.title?.text || block.altText);
                break;
            case "callout":
                paragraphs.push([block.title?.text, block.text.text].filter(Boolean).join(": "));
                break;
            case "unsupported":
                paragraphs.push(block.text);
                break;
            case "actions":
            case "divider":
                break;
        }
    }
    return paragraphs
        .map((paragraph) => paragraph.trim())
        .filter(Boolean)
        .join("\n\n");
}

/** Everything in these blocks that can be pressed, in the order it is drawn. */
export function pressables(blocks: readonly UiBlock[]): (UiButton | UiOverflow | UiSelect)[] {
    const found: (UiButton | UiOverflow | UiSelect)[] = [];
    const take = (element: UiElement | undefined): void => {
        if (element && (element.type === "button" || element.type === "overflow" || element.type === "static_select")) {
            found.push(element);
        }
    };
    for (const block of blocks) {
        if (block.type === "section") {
            take(block.accessory);
        } else if (block.type === "actions") {
            block.elements.forEach(take);
        }
    }
    return found;
}

/** What a press asks for: which element, and — for a menu — which of its choices. */
export interface UiPress {
    blockId: string;
    actionId: string;
    value?: string;
}

/**
 * The element a press names, with the value it carries — or nothing, when the blocks as stored hold no
 * such element or no such choice.
 *
 * The service asks this before it tells RocketChat anything: a press is something a person did to
 * **what they were shown**, so it is checked against the copy that was stored, and the app it goes to
 * is the one that copy names — never one the browser supplied. A button's value is its own; a menu's
 * is whichever of its options was chosen.
 */
export function findAction(
    blocks: readonly UiBlock[],
    press: UiPress
): { appId: string; blockId: string; actionId: string; value: string | undefined } | undefined {
    for (const element of pressables(blocks)) {
        if (element.blockId !== press.blockId || element.actionId !== press.actionId || !element.appId) {
            continue;
        }
        if (element.type === "button") {
            if (press.value !== undefined && press.value !== (element.value ?? "")) {
                continue;
            }
            return { appId: element.appId, blockId: element.blockId, actionId: element.actionId, value: element.value };
        }
        const option = element.options.find((each) => each.value === press.value);
        if (option) {
            return { appId: element.appId, blockId: element.blockId, actionId: element.actionId, value: option.value };
        }
    }
    return undefined;
}

/**
 * What an app answered a press with, reduced to what Note can act on.
 *
 * `done` covers the common case — the app updated the message, which arrives as an edit like any
 * other. `view` is the app asking to open or redraw a modal, a side panel or a banner: a **modal** is
 * drawn as a form held by a draft (ADR 0231, `surface.ts`), and `view` carries what the app sent for
 * it, unread — the caller reads it through `readView`. The other two surfaces are not drawn (ADR 0230)
 * and the person is told to finish in RocketChat. `close` is the app closing the modal it opened.
 * `errors` is the app's own words for what went wrong, and `fields` the same words by the field they
 * are about, which is how a form says "this one" rather than "something".
 */
export type UiAnswer =
    | { kind: "done" }
    | { kind: "view"; surface: string; view?: unknown }
    | { kind: "close" }
    | { kind: "error"; message: string; fields?: Record<string, string> };

/** RocketChat's interaction response (`IUIKitResponse`), read. */
export function readAnswer(value: unknown): UiAnswer {
    const raw = record(value);
    const type = str(raw?.type);
    if (type === "errors") {
        const errors = record(raw?.errors);
        const fields: Record<string, string> = {};
        for (const [key, entry] of Object.entries(errors ?? {})) {
            if (typeof entry === "string" && entry.trim()) {
                fields[key] = entry;
            }
        }
        const said = Object.values(fields);
        return {
            kind: "error",
            message: said.join(" ") || "The app refused that.",
            ...(said.length > 0 ? { fields } : {})
        };
    }
    if (type.endsWith(".close")) {
        return { kind: "close" };
    }
    if (type.endsWith(".open") || type.endsWith(".update")) {
        // `modal.open`, `contextual_bar.update`, `banner.open` — a surface, named by its first half.
        return {
            kind: "view",
            surface: type.slice(0, type.lastIndexOf(".")),
            ...(raw?.view !== undefined ? { view: raw.view } : {})
        };
    }
    return { kind: "done" };
}

/**
 * A press as one string — which control, and which of its choices — so a row can say which of its
 * controls is waiting on the app. A menu's own key, with an empty value, is a prefix of every choice's.
 */
export function pressKey(element: UiTarget, value: string | undefined): string {
    return `${element.blockId}/${element.actionId}/${value ?? ""}`;
}
