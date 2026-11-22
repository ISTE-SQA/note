import { logger } from "@/lib/logger";
import { currentUser } from "@/state/auth";
import { watch } from "vue";

/**
 * The phone's tab-card pictures (`TabPreview.vue`), kept between openings of the grid **and between
 * page loads**.
 *
 * Kept in memory they only lasted as long as the page, and a phone reloads the page all the time: the
 * browser evicts a tab in the background, the app is swiped away and opened again. Every one of those
 * started the grid over as a wall of icons that filled in over a few seconds. So the last picture of
 * each container is also written to IndexedDB, and a card with nothing in memory reads it from there —
 * a few milliseconds rather than an embed mounted, settled and copied. A fresh picture is still taken
 * in the background on every opening; this only decides what is shown until it arrives.
 *
 * **What is stored is the DOM, not an image**, for the reason `static-snapshot.ts` gives: the pictures
 * are styled by adopted stylesheets, which no image of a page keeps. A picture is its node tree as
 * plain data, with each shadow root naming its sheets by the hash of their text; the text of a sheet
 * is stored once however many pictures use it, because most of them are the same few sheets of the
 * same few plugins. On the way back the sheets are rebuilt as constructed sheets and adopted exactly
 * as the originals were.
 *
 * **It belongs to an account.** The database is named for the user, and signing out deletes it: a
 * picture of a document is the document, and the next person to sign in on this phone must not see it.
 */

/** How many containers keep a picture, oldest out. The grid shows one workspace's tabs, not forty. */
const KEPT = 40;

/** A picture bigger than this is kept in memory only: a card is not worth megabytes of somebody's disk. */
const MAX_STORED_CHARS = 1_500_000;

type NodeRecord = string | ElementRecord;

interface ElementRecord {
    /** Local name. */
    t: string;
    /** Namespace, when it is not HTML's — an SVG diagram's nodes have to be created as SVG. */
    ns?: string;
    /** Attributes as `[name, value, namespace?]`. */
    a?: [string, string, string?][];
    c?: NodeRecord[];
    /** The element's own shadow root, for a view nested in a view. */
    s?: ShadowRecord;
}

interface ShadowRecord {
    /** Sheet ids, in adoption order. */
    sheets: string[];
    c: NodeRecord[];
}

/** The small half of a stored picture: what eviction and change detection read. */
interface Entry {
    containerId: string;
    takenAt: number;
    /** Every sheet the picture uses, so a sheet nobody uses any more can be dropped. */
    sheets: string[];
    /** A hash of the tree, so an unchanged picture is not written again. */
    fingerprint: string;
}

interface SheetRecord {
    id: string;
    text: string;
}

const XHTML = "http://www.w3.org/1999/xhtml";

// --- in memory ------------------------------------------------------------------------------------

/** The last picture of each container this page has seen, taken or read back. Bounded like the store. */
const pictures = new Map<string, HTMLElement>();

function inMemory(containerId: string, snapshot: HTMLElement): void {
    pictures.delete(containerId);
    pictures.set(containerId, snapshot);
    for (const oldest of pictures.keys()) {
        if (pictures.size <= KEPT) {
            break;
        }
        pictures.delete(oldest);
    }
}

/** The picture to show at once, if this page already has one. */
export function rememberedPicture(containerId: string): HTMLElement | undefined {
    return pictures.get(containerId);
}

/**
 * A new picture of `containerId`: shown from memory from now on, and written to the device on an idle
 * moment unless it is the same picture as the one already there.
 */
export function keepPicture(containerId: string, snapshot: HTMLElement): void {
    inMemory(containerId, snapshot);
    const userId = currentUser.value?.id;
    if (!userId) {
        return;
    }
    void idle()
        .then(() => store(userId, containerId, snapshot))
        .catch((error) => logger.debug(`could not keep the tab picture of ${containerId}`, error));
}

/**
 * The picture of `containerId` kept on this device, if there is one. Also put in memory, so the next
 * card that asks does not read it again.
 */
export async function storedPicture(containerId: string): Promise<HTMLElement | undefined> {
    const userId = currentUser.value?.id;
    if (!userId) {
        return undefined;
    }
    try {
        const db = await open(userId);
        const read = db.transaction(["entries", "trees"], "readonly");
        const [entry, tree] = await Promise.all([
            request<Entry | undefined>(read.objectStore("entries").get(containerId)),
            request<ShadowRecord | undefined>(read.objectStore("trees").get(containerId))
        ]);
        if (!entry || !tree) {
            return undefined;
        }
        await loadSheets(db, entry.sheets);
        // Signed out, or somebody newer, while this was being read.
        if (currentUser.value?.id !== userId) {
            return undefined;
        }
        fingerprints.set(containerId, entry.fingerprint);
        const snapshot = document.createElement("div");
        buildShadow(tree, snapshot);
        // A picture taken while this was being read is newer than it: keep that one.
        const newer = pictures.get(containerId);
        if (newer) {
            return newer;
        }
        inMemory(containerId, snapshot);
        return snapshot;
    } catch (error) {
        logger.debug(`could not read the tab picture of ${containerId}`, error);
        return undefined;
    }
}

// --- to and from plain data -----------------------------------------------------------------------

/** Each sheet's id and text, worked out once per sheet object: reading a big sheet's rules is not free. */
const sheetIds = new WeakMap<CSSStyleSheet, SheetRecord>();
/** Sheets rebuilt from the store, by id, so every picture that uses one adopts the same object. */
const rebuilt = new Map<string, CSSStyleSheet>();

function sheetRecord(sheet: CSSStyleSheet): SheetRecord {
    let known = sheetIds.get(sheet);
    if (!known) {
        let text = "";
        try {
            text = Array.from(sheet.cssRules, (rule) => rule.cssText).join("\n");
        } catch {
            // A sheet whose rules cannot be read draws nothing in the stored copy.
        }
        known = { id: hash(text), text };
        sheetIds.set(sheet, known);
        rebuilt.set(known.id, sheet);
    }
    return known;
}

function shadowOf(root: ShadowRoot, sheets: Map<string, SheetRecord>): ShadowRecord {
    const ids = root.adoptedStyleSheets.map((sheet) => {
        const record = sheetRecord(sheet);
        sheets.set(record.id, record);
        return record.id;
    });
    return { sheets: ids, c: childrenOf(root, sheets) };
}

function childrenOf(parent: Node, sheets: Map<string, SheetRecord>): NodeRecord[] {
    const children: NodeRecord[] = [];
    for (const child of parent.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
            children.push((child as Text).data);
        } else if (child instanceof Element) {
            children.push(elementOf(child, sheets));
        }
    }
    return children;
}

function elementOf(element: Element, sheets: Map<string, SheetRecord>): ElementRecord {
    const record: ElementRecord = { t: element.localName };
    if (element.namespaceURI && element.namespaceURI !== XHTML) {
        record.ns = element.namespaceURI;
    }
    const attributes: [string, string, string?][] = [];
    for (const attribute of element.attributes) {
        // An object URL dies with the page that made it; stored, it would be a broken image.
        if (attribute.value.startsWith("blob:")) {
            continue;
        }
        attributes.push(
            attribute.namespaceURI
                ? [attribute.name, attribute.value, attribute.namespaceURI]
                : [attribute.name, attribute.value]
        );
    }
    if (attributes.length > 0) {
        record.a = attributes;
    }
    const children = childrenOf(element, sheets);
    if (children.length > 0) {
        record.c = children;
    }
    if (element.shadowRoot) {
        record.s = shadowOf(element.shadowRoot, sheets);
    }
    return record;
}

function buildShadow(record: ShadowRecord, host: Element): void {
    let root: ShadowRoot;
    try {
        root = host.attachShadow({ mode: "open" });
    } catch {
        return;
    }
    root.adoptedStyleSheets = record.sheets.flatMap((id) => rebuilt.get(id) ?? []);
    for (const child of record.c) {
        root.append(build(child));
    }
}

function build(record: NodeRecord): Node {
    if (typeof record === "string") {
        return document.createTextNode(record);
    }
    const element = record.ns ? document.createElementNS(record.ns, record.t) : document.createElement(record.t);
    for (const [name, value, ns] of record.a ?? []) {
        try {
            if (ns) {
                element.setAttributeNS(ns, name, value);
            } else {
                element.setAttribute(name, value);
            }
        } catch {
            // A name the parser accepted and `setAttribute` does not: the picture goes without it.
        }
    }
    for (const child of record.c ?? []) {
        element.append(build(child));
    }
    if (record.s) {
        buildShadow(record.s, element);
    }
    return element;
}

// --- the store ------------------------------------------------------------------------------------

/** What is on the device already, so a picture that has not changed is not written again. */
const fingerprints = new Map<string, string>();
/** Sheets known to be in the store this session, so their text is written once. */
const storedSheets = new Set<string>();

async function store(userId: string, containerId: string, snapshot: HTMLElement): Promise<void> {
    if (!snapshot.shadowRoot) {
        return;
    }
    const sheets = new Map<string, SheetRecord>();
    const tree = shadowOf(snapshot.shadowRoot, sheets);
    const text = JSON.stringify(tree);
    if (text.length > MAX_STORED_CHARS) {
        return;
    }
    const fingerprint = `${text.length}:${hash(text)}`;
    if (fingerprints.get(containerId) === fingerprint) {
        return;
    }
    const db = await open(userId);
    if (currentUser.value?.id !== userId) {
        return;
    }
    const write = db.transaction(["entries", "trees", "sheets"], "readwrite");
    const entry: Entry = { containerId, takenAt: Date.now(), sheets: [...sheets.keys()], fingerprint };
    write.objectStore("entries").put(entry);
    write.objectStore("trees").put(tree, containerId);
    for (const sheet of sheets.values()) {
        if (!storedSheets.has(sheet.id)) {
            write.objectStore("sheets").put(sheet);
        }
    }
    await done(write);
    fingerprints.set(containerId, fingerprint);
    for (const id of sheets.keys()) {
        storedSheets.add(id);
    }
    await evict(db);
}

/** Down to {@link KEPT} pictures, oldest first, and then every sheet none of those uses. */
async function evict(db: IDBDatabase): Promise<void> {
    const read = db.transaction("entries", "readonly");
    const entries = await request<Entry[]>(read.objectStore("entries").getAll());
    if (entries.length <= KEPT) {
        return;
    }
    entries.sort((a, b) => a.takenAt - b.takenAt);
    const gone = entries.slice(0, entries.length - KEPT);
    const used = new Set(entries.slice(entries.length - KEPT).flatMap((entry) => entry.sheets));
    const write = db.transaction(["entries", "trees", "sheets"], "readwrite");
    for (const entry of gone) {
        write.objectStore("entries").delete(entry.containerId);
        write.objectStore("trees").delete(entry.containerId);
        fingerprints.delete(entry.containerId);
    }
    const sheetIdsStored = await request<IDBValidKey[]>(write.objectStore("sheets").getAllKeys());
    for (const id of sheetIdsStored) {
        if (typeof id === "string" && !used.has(id)) {
            write.objectStore("sheets").delete(id);
            storedSheets.delete(id);
        }
    }
    await done(write);
}

async function loadSheets(db: IDBDatabase, ids: readonly string[]): Promise<void> {
    const missing = ids.filter((id) => !rebuilt.has(id));
    if (missing.length === 0) {
        return;
    }
    const read = db.transaction("sheets", "readonly");
    const records = await Promise.all(
        missing.map((id) => request<SheetRecord | undefined>(read.objectStore("sheets").get(id)))
    );
    for (const record of records) {
        if (!record || rebuilt.has(record.id)) {
            continue;
        }
        const sheet = new CSSStyleSheet();
        try {
            sheet.replaceSync(record.text);
        } catch {
            continue;
        }
        rebuilt.set(record.id, sheet);
        storedSheets.add(record.id);
    }
}

const databases = new Map<string, Promise<IDBDatabase>>();

function databaseName(userId: string): string {
    return `note-tab-pictures:${userId}`;
}

function open(userId: string): Promise<IDBDatabase> {
    let opening = databases.get(userId);
    if (!opening) {
        opening = new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(databaseName(userId), 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                db.createObjectStore("entries", { keyPath: "containerId" });
                db.createObjectStore("trees");
                db.createObjectStore("sheets", { keyPath: "id" });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error ?? new Error("could not open the tab picture store"));
        });
        // A store that could not be opened is asked again next time rather than failing for ever.
        opening.catch(() => databases.delete(userId));
        databases.set(userId, opening);
    }
    return opening;
}

/** Signing out, or in as somebody else: the pictures were of the last account's containers. */
watch(currentUser, (now, before) => {
    if (!before || now?.id === before.id) {
        return;
    }
    pictures.clear();
    fingerprints.clear();
    storedSheets.clear();
    const closing = databases.get(before.id);
    databases.delete(before.id);
    void (closing ?? Promise.resolve(undefined))
        .then((db) => db?.close())
        // A store that never opened has nothing to close; it is deleted either way.
        .catch(() => undefined)
        .finally(() => {
            indexedDB.deleteDatabase(databaseName(before.id));
        });
});

// --- helpers --------------------------------------------------------------------------------------

function request<T>(req: IDBRequest): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result as T);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
    });
}

function done(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
        transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    });
}

function idle(): Promise<void> {
    return new Promise((resolve) => {
        if ("requestIdleCallback" in window) {
            window.requestIdleCallback(() => resolve(), { timeout: 2000 });
        } else {
            setTimeout(resolve, 50);
        }
    });
}

/** cyrb53: a fast, well-spread 53-bit string hash. Not for security — for "is this the same text". */
function hash(text: string): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
