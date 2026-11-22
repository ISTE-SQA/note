import type { CreateContainerRequest } from "@note/protocol";
import { eq } from "drizzle-orm";
import { LoroDoc } from "loro-crdt";
import type { Actor } from "../../auth/principal.js";
import type { Database } from "../../db/index.js";
import { containers } from "../../db/schema.js";
import { badRequest, conflict, forbidden } from "../../http/errors.js";
import type { AclService } from "../acl.js";
import type { ContainerTypeDescriptor } from "../registry.js";
import type { ServiceAttachments } from "../service.js";

/**
 * What `ContainerService.create` asks before it writes a row, and the first content it writes after:
 * whether a service may create this type here, whether the text or document it brought can go in,
 * whether a caller's own id is free — and then that text or document, before the "created" event.
 *
 * A module of its own because every one of these is a refusal or a write that `create` makes in a
 * fixed order around one insert, and none of them needs the rest of the service.
 */

/**
 * Refuses a service creating a type it does not declare, except inside a container that is one of
 * its own types. A person passes untouched.
 */
export async function assertServiceMayCreateIn(
    acl: AclService,
    actor: Actor,
    parentId: string,
    type: string
): Promise<void> {
    if (typeof actor !== "string" && !actor.service.containerTypes.includes(type)) {
        // A type the service does not declare is allowed inside a container that *is* one of its
        // types — a mail attachment is a `file` in a `mail-message` — and nowhere else. See
        // `AclService.resolveService`, where the same rule governs reading it afterwards; without
        // both halves a service could create a child and then not be able to fill it.
        if (!(await acl.serviceMayReachInside(actor.service, parentId, type))) {
            acl.requireServiceType(actor.service, type);
        }
    }
}

/** Refuses a create's markdown `content` when this type's content is not something the platform writes. */
export async function assertContentWritable(
    attached: ServiceAttachments,
    content: string | undefined,
    type: string
): Promise<void> {
    if (content !== undefined && !(attached.content && (await attached.content.writable(type)))) {
        throw badRequest(`A ${type} container's content is not markdown, so the platform cannot write it`);
    }
}

/** A conflict when a caller-chosen container id is already taken (ADR 0045). */
export async function assertIdUnused(db: Database, id: string): Promise<void> {
    const [existing] = await db.select({ id: containers.id }).from(containers).where(eq(containers.id, id)).limit(1);
    if (existing) {
        throw conflict("A container with that id already exists");
    }
}

/** Writes a new container's markdown or first document, both already checked as writable by `create`. */
export async function writeFirstContent(
    attached: ServiceAttachments,
    actor: Actor,
    id: string,
    content: string | undefined,
    seed: Uint8Array | undefined
): Promise<void> {
    if (content !== undefined && content.length > 0) {
        // Before the event, which is the point: whoever hears "created" and reads the text
        // finds it there.
        await attached.content!.apply(id, content, "replace");
    }
    if (seed) {
        // The same before-the-event, for a layout only its plugin knows (ADR 0223).
        await attached.content!.seed(
            id,
            seed,
            typeof actor === "string" ? undefined : `plugin:${actor.service.pluginId}`
        );
    }
}

/**
 * The bytes of a create's `crdt`, or a refusal — asked before the row is written, like `content`,
 * so a document that cannot go in is an error and not an empty container (ADR 0223).
 *
 * A person who may create here could have opened the new container and written the same bytes
 * over the socket a moment later, so this grants nothing that create and `edit` did not already.
 * The refusals are the ones that write keeps: a type the platform authors, and for a service, any
 * type but its own (`PUT /api/containers/:id/crdt`). The bytes are imported into a scratch document
 * first, so garbage is a 400 here rather than a row whose document fails to load.
 */
export function firstDocument(
    attached: ServiceAttachments,
    actor: Actor,
    descriptor: ContainerTypeDescriptor,
    request: CreateContainerRequest
): Uint8Array | undefined {
    if (request.crdt === undefined) {
        return undefined;
    }
    if (request.content !== undefined) {
        throw badRequest("A container is created with `content` or with `crdt`, not both");
    }
    if (request.linkTo) {
        throw badRequest("A link has no document of its own");
    }
    if (descriptor.serverAuthored) {
        throw badRequest(`A ${descriptor.type} container's content is written by the platform`);
    }
    if (typeof actor !== "string" && !actor.service.containerTypes.includes(descriptor.type)) {
        throw forbidden(`A service writes the document of its own types only, and ${descriptor.type} is not one`);
    }
    if (!attached.content) {
        throw badRequest("This server cannot write a document as the container is created");
    }
    const bytes = Buffer.from(request.crdt, "base64");
    if (bytes.length === 0) {
        throw badRequest("`crdt` was empty or not base64");
    }
    try {
        new LoroDoc().import(bytes);
    } catch {
        throw badRequest("`crdt` is not a Loro update");
    }
    return bytes;
}
