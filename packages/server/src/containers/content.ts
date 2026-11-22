import type { LoroText } from "loro-crdt";
import type { Actor } from "../auth/principal.js";
import { minimalSplice, planEdits, type Splice, type TextEdit } from "./text-edits.js";
import type { CrdtService } from "../crdt/service.js";
import { badRequest } from "../http/errors.js";
import type { AclService } from "./acl.js";
import type { ContainerTypeRegistry } from "./registry.js";

/**
 * Writing markdown into a container's content document, server-side (D2: the server is a full peer).
 *
 * There are two callers and there should only ever be one implementation. The agent's
 * `create_container` / `edit_container` had this inline in `agent/tools.ts`; ADR 0010 adds a plugin
 * service as the second caller, because a service holds no CRDT documents and the gateway refuses
 * binary frames from one on purpose — so this route is the only way a mail message's body can be put
 * into the container the mail service just created for it.
 *
 * `document@1` — one Loro text container named `content` holding markdown source (ADR 0001) — is the
 * one layout the platform knows how to write, which is the same rule `DocumentProjection` follows for
 * reading. Anything else belongs to its plugin and is refused rather than mangled.
 */

export interface ContentWriterDeps {
    crdt: CrdtService;
    acl: AclService;
    types: ContainerTypeRegistry;
    /** Publishes the resulting update to open sockets, so the change is live rather than on reload. */
    publish: (containerId: string, payload: Uint8Array, assistantFor?: string) => void;
}

/**
 * Who is writing, for the frame that carries the result to the windows watching the document.
 *
 * The one case that has an answer is the assistant: a window may take back an edit the assistant made
 * into a document it has open, and it may take back only that (ADR 0084). A plugin service mirroring a
 * mail message passes nothing, which is what every other write here is.
 */
export interface WriteBy {
    /** The person whose assistant made this write, when one did. */
    assistantFor?: string;
}

const markdownSchema = "document@1";

/** The one server-side writer of markdown into a container's content document. */
export class ContentWriter {
    constructor(private readonly deps: ContentWriterDeps) {}

    /** Whether this type's content is markdown the platform may write. Cheap, and used to say no early. */
    async writable(type: string): Promise<boolean> {
        const descriptor = await this.deps.types.describeType(type);
        return descriptor.crdtSchema === markdownSchema;
    }

    /**
     * Replaces or appends to a container's markdown. Returns the number of characters written.
     *
     * `edit` is required, and for a plugin service that is the only grade there is — but the service
     * rule also confines it to its own container types, so a mail service can fill a mail message and
     * cannot touch a document. That is `AclService.requireActor`'s job and it is not repeated here.
     */
    async write(
        actor: Actor,
        containerId: string,
        type: string,
        content: string,
        mode: "replace" | "append"
    ): Promise<number> {
        await this.deps.acl.requireActor(actor, containerId, "edit");
        if (!(await this.writable(type))) {
            throw badRequest(`A ${type} container's content is not markdown, so the platform cannot write it`);
        }
        return this.apply(containerId, content, mode);
    }

    /**
     * The markdown a container holds, for a reader that is not going to edit it.
     *
     * `view`, not `edit`: reading somebody's mirrored chat message is reading, and the guard is the
     * same one every other read goes through (CLAUDE.md §4.2). A type whose content is not markdown
     * answers with nothing rather than with a mangled projection of a layout this does not know —
     * there is no honest string to return for a spreadsheet.
     */
    async read(actor: Actor, containerId: string, type: string): Promise<string> {
        await this.deps.acl.requireActor(actor, containerId, "view");
        if (!(await this.writable(type))) {
            return "";
        }
        const doc = await this.deps.crdt.document(containerId, "content");
        return doc.getText("content").toString();
    }

    /**
     * The markdown as this writer's replica holds it, without a permission check — the source the
     * agent's `read_document` shows. The same replica {@link edit} plans against, so a `find` copied
     * from what was read is matched against the text it was copied from.
     */
    async source(containerId: string): Promise<string> {
        return (await this.deps.crdt.document(containerId, "content")).getText("content").toString();
    }

    /**
     * The write itself, without the permission check — for callers that have already made one and
     * know the type, which is the agent's tools and nothing else. Kept separate so that "who may do
     * this" and "what it does" do not have to be answered in the same place twice.
     */
    async apply(containerId: string, content: string, mode: "replace" | "append", by: WriteBy = {}): Promise<number> {
        const applied = await this.deps.crdt.mutate(containerId, "content", (doc) => {
            const text = doc.getText("content");
            if (mode === "replace") {
                // Only what differs — see `text-edits.ts`. A rewrite that changed one paragraph used to
                // delete and re-insert every character, and with them every caret and anchor on the page.
                splice(text, minimalSplice(text.toString(), content));
            } else {
                const existing = text.toString();
                const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
                text.insert(text.length, `${separator}${content}`);
            }
        });
        if (applied) {
            this.deps.publish(containerId, applied.payload, by.assistantFor);
        }
        return content.length;
    }

    /**
     * A new container's first content, as a peer's update — `crdt` on a create (ADR 0223).
     *
     * Any layout, because the bytes are the plugin's own: this is the same write a window makes over
     * the socket, a moment earlier. No permission check, like {@link apply} — the create that calls
     * this has made one, and the container is too new for anybody else to hold.
     */
    async seed(containerId: string, update: Uint8Array, peer: string | undefined): Promise<void> {
        const applied = await this.deps.crdt.begin(containerId, "content", update, peer);
        this.deps.publish(containerId, applied.payload);
    }

    /**
     * Changes parts of a container's markdown in place: each edit's exact `find` becomes its `replace`.
     *
     * Planned against the text **inside** the document's lock, so what was matched is what is changed
     * even if somebody is typing in the page at the same moment. All or nothing: an edit that does not
     * match refuses the whole list before a character is touched, with a sentence saying which one and
     * why. No permission check, like {@link apply} — the caller has made one.
     */
    async edit(
        containerId: string,
        edits: readonly TextEdit[],
        by: WriteBy = {}
    ): Promise<{ result: string; changed: { from: number; to: number }[] }> {
        let refused: string | undefined;
        let outcome: { result: string; changed: { from: number; to: number }[] } = { result: "", changed: [] };
        const applied = await this.deps.crdt.mutate(containerId, "content", (doc) => {
            const text = doc.getText("content");
            const plan = planEdits(text.toString(), edits);
            if (!plan.ok) {
                refused = plan.error;
                return;
            }
            for (const step of plan.splices) {
                splice(text, step);
            }
            outcome = { result: plan.result, changed: plan.changed };
        });
        if (refused !== undefined) {
            throw badRequest(refused);
        }
        if (applied) {
            this.deps.publish(containerId, applied.payload, by.assistantFor);
        }
        return outcome;
    }
}

function splice(text: LoroText, step: Splice): void {
    if (step.remove > 0) {
        text.delete(step.at, step.remove);
    }
    if (step.insert.length > 0) {
        text.insert(step.at, step.insert);
    }
}
