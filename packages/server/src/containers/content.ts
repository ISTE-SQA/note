import type { Actor } from "../auth/principal.js";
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
    publish: (containerId: string, payload: Uint8Array) => void;
}

const markdownSchema = "document@1";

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
     * The write itself, without the permission check — for callers that have already made one and
     * know the type, which is the agent's tools and nothing else. Kept separate so that "who may do
     * this" and "what it does" do not have to be answered in the same place twice.
     */
    async apply(containerId: string, content: string, mode: "replace" | "append"): Promise<number> {
        const applied = await this.deps.crdt.mutate(containerId, "content", (doc) => {
            const text = doc.getText("content");
            if (mode === "replace") {
                text.delete(0, text.length);
                text.insert(0, content);
            } else {
                const existing = text.toString();
                const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
                text.insert(text.length, `${separator}${content}`);
            }
        });
        if (applied) {
            this.deps.publish(containerId, applied.payload);
        }
        return content.length;
    }
}
