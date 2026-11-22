import { logger } from "@/lib/logger";
import { documents } from "@/lib/document";
import { containersById, findContainer } from "@/state/containers";
import { documentText } from "@note/editor-document";
import type { Container } from "@note/protocol";
import { onBeforeUnmount, ref, shallowRef, watch, type Ref, type ShallowRef } from "vue";

/**
 * The document a view of **part of a document** reads its text from — a section (ADR 0011) or a fenced
 * code block (ADR 0084). Neither holds a CRDT of its own, so both walk up to the document above them,
 * open it, and follow its text; `SectionView` and `CodeView` differ only in what they cut out of it.
 */
export interface OwningDocument {
    /** The nearest ancestor that is not itself part of a document — the document the text belongs to. */
    documentId: Ref<string | undefined>;
    source: Ref<string>;
    failure: Ref<string | undefined>;
    /** The document above this one is not this reader's to open. Its own state, because it is not a fault. */
    denied: Ref<boolean>;
    lease: ShallowRef<{ release: () => void } | undefined>;
    stopUpdates: (() => void) | undefined;
}

/** What {@link followOwningDocument} needs to know about the view it serves. */
export interface OwningDocumentOptions {
    /** The container the view shows. */
    containerId: () => string;
    /** Whether an ancestor of `type` is still part of the document, so the walk goes on past it. */
    partOfDocument: (type: string) => boolean;
    /** The failure shown when the walk finds no document. */
    notFound: string;
    /** The failure shown when opening the document throws. */
    notOpened: string;
    /** What the log line says was being done when it threw. */
    logMessage: string;
}

/** The view's refs, created empty; made first so the view's own computeds can read them. */
export function owningDocumentState(): OwningDocument {
    return {
        documentId: ref<string>(),
        source: ref(""),
        failure: ref<string>(),
        denied: ref(false),
        lease: shallowRef<{ release: () => void }>(),
        stopUpdates: undefined
    };
}

/**
 * The document this belongs to, or why there is none to be had.
 *
 * `"denied"` is a real answer and not a failure: a grant can name this row — one written before the
 * dialog stopped offering it, or by hand — and the text is still in a document nobody has shared, so
 * the walk stops at a parent that is simply not there for this reader. It is asked for through
 * `findContainer`, which uses the batch route: a refusal comes back as an id that is missing from the
 * answer rather than as a 404 in the console (ADR 0059).
 */
async function findDocument(
    stoppedAt: Ref<string | undefined>,
    options: OwningDocumentOptions
): Promise<string | "denied" | undefined> {
    stoppedAt.value = undefined;
    // Typed explicitly: `parent` below is derived from it and it from `parent`, which without an
    // annotation is a circular inference rather than a type.
    let current: Container | undefined =
        containersById.get(options.containerId()) ?? (await findContainer(options.containerId()));
    if (!current) {
        stoppedAt.value = options.containerId();
        return "denied";
    }
    // Bounded rather than trusting the data: a cycle here would be a tree the server refuses to
    // write, and hanging the tab over it is worse than showing nothing.
    for (let hops = 0; hops < 32 && current.parentId; hops += 1) {
        const parent: Container | undefined =
            containersById.get(current.parentId) ?? (await findContainer(current.parentId));
        if (!parent) {
            stoppedAt.value = current.parentId;
            return "denied";
        }
        if (!options.partOfDocument(parent.type)) {
            return parent.id;
        }
        current = parent;
    }
    return undefined;
}

/** Lets go of the document and stops following its text. */
function close(state: OwningDocument): void {
    state.stopUpdates?.();
    state.stopUpdates = undefined;
    state.lease.value?.release();
    state.lease.value = undefined;
}

/** Walks to the document, opens it and follows its text into `source`; a failure is said in `failure`. */
async function open(
    state: OwningDocument,
    stoppedAt: Ref<string | undefined>,
    options: OwningDocumentOptions
): Promise<void> {
    close(state);
    state.failure.value = undefined;
    state.denied.value = false;
    state.source.value = "";
    try {
        const owner = await findDocument(stoppedAt, options);
        if (owner === "denied") {
            state.denied.value = true;
            return;
        }
        if (!owner) {
            state.failure.value = options.notFound;
            return;
        }
        state.documentId.value = owner;
        const opened = documents.open(owner);
        state.lease.value = opened;
        await opened.handle.ready;
        const content = documentText(opened.handle.doc);
        state.source.value = content.toString();
        state.stopUpdates = opened.handle.onRemoteUpdate(() => {
            state.source.value = content.toString();
        });
    } catch (error) {
        state.failure.value = options.notOpened;
        logger.warn(options.logMessage, options.containerId(), error);
    }
}

/**
 * Opens the document above the view's container now and again whenever the container changes, and
 * lets go of it on unmount.
 *
 * It also keeps the container the walk stopped at, so that its arrival can be the reason to walk again.
 *
 * **A refusal here is an absence, and an absence is not final.** The rows a section is walked out of
 * are the platform's own projection of a document (ADR 0011): the heading is typed, the text syncs,
 * and the row for it is written afterwards and arrives on the change feed. So this walk can run
 * against a copy that has not been told about the section yet — and, before this, said the document
 * was not shared and went on saying it until the tab was reloaded. Walking again costs a lookup in a
 * map, and only ever happens when a container this one was actually waiting for turns up.
 */
export function followOwningDocument(state: OwningDocument, options: OwningDocumentOptions): void {
    const stoppedAt = ref<string>();
    watch(
        () => (stoppedAt.value ? containersById.get(stoppedAt.value) : undefined),
        (arrived) => {
            if (arrived) {
                void open(state, stoppedAt, options);
            }
        }
    );

    watch(options.containerId, () => open(state, stoppedAt, options), { immediate: true });

    onBeforeUnmount(() => close(state));
}
