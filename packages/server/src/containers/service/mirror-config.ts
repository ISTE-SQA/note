import type { Actor } from "../../auth/principal.js";
import { badRequest, forbidden } from "../../http/errors.js";
import type { ContainerTypeDescriptor, ContainerTypeRegistry } from "../registry.js";

/**
 * Who may write the `config` of a container a mirror made, and how much of it anybody may write.
 *
 * A mirror keeps its upstream locator in `config` — a RocketChat room's `channelId`, a message's
 * `messageId` and stored blocks, a mail folder's IMAP `path`, a wiki page's `wikiTitle` and `pageId`
 * — and its service then acts there **with the owner's credential**. `edit` on the container used to
 * be enough to rewrite that locator, so a grantee on one shared room could point it at another room
 * of the owner's and have the service fetch that room into the row they read, or post into it as the
 * owner (security review 2026-12-14, H4). ADR 0112 had already closed the same door for the account
 * itself (`assertMayConfigure`); this closes it for everything the account's mirror made.
 */

/**
 * The most a **person** may write into one container's `config`, serialised as JSON.
 *
 * The largest a person writes today is a RocketChat draft holding an app's form, about 5 KiB, and
 * the largest of any type is a mirrored message's blocks at about 2.5 KiB (measured on the dev
 * instance, 2026-12-14). `config` travels whole in every first copy, catch-up page and listing, so a
 * megabyte of it is a megabyte to every reader (M7). A service is held only to the HTTP body limit:
 * a RocketChat server's avatar and emoji maps grow with the server, and a cap that broke a large
 * server's mirror would be a regression with nothing gained, since the service is the one writer of
 * those rows.
 */
export const personConfigBytes = 64 * 1024;

/**
 * Whether `descriptor` is a type whose `config` a mirror's service reads as where to act upstream:
 * **derived** (something other than a person decides it exists) and of a plugin that holds a
 * credential (some type of the plugin declares secrets).
 *
 * Both halves are needed. `derived` alone takes in a calendar's month folders, which a grantee's
 * browser creates with their `{ year, month }` when an event lands in a new month, and a document's
 * sections, which only the platform writes; neither is acted on with anybody's credential. A
 * credential alone takes in drafts, which are a person's own writing — those are the mail and chat
 * services' to check against the room or thread they are filed in.
 */
async function isMirrorType(types: ContainerTypeRegistry, descriptor: ContainerTypeDescriptor): Promise<boolean> {
    if (!descriptor.derived) {
        return false;
    }
    const known = await types.knownTypes();
    return known.some((type) => type.pluginId === descriptor.pluginId && type.secrets.length > 0);
}

/** Refuses a `config` above {@link personConfigBytes} from a person; nothing for a service. */
function assertConfigSize(actor: Actor, config: Record<string, unknown> | null | undefined): void {
    if (typeof actor !== "string" || config === undefined || config === null) {
        return;
    }
    const bytes = Buffer.byteLength(JSON.stringify(config));
    if (bytes > personConfigBytes) {
        throw badRequest(`A container's configuration may be at most ${personConfigBytes} bytes; this is ${bytes}`);
    }
}

/**
 * Refuses a person who is not the owner writing the `config` of a mirror type — on an update, any
 * change to it; on a create, the row itself, whatever its `config`, since a create is a `config`
 * written from nothing and a row with no locator is still the mirror's to make (a grantee on a shared
 * room would otherwise make a message there naming another room's message, and `react` would act on
 * it as the owner). The owner and the plugin's own service may, as for an account
 * (`assertMayConfigure`). Also bounds a person's `config` at {@link personConfigBytes}.
 *
 * `ownerId` is the row's owner — for a create, the parent's, which the row takes. `config` is
 * `undefined` when the write leaves it alone.
 */
export async function assertMayWriteConfig(
    types: ContainerTypeRegistry,
    actor: Actor,
    ownerId: string,
    descriptor: ContainerTypeDescriptor,
    config: Record<string, unknown> | null | undefined,
    write: "create" | "update"
): Promise<void> {
    assertConfigSize(actor, config);
    if (typeof actor !== "string" || actor === ownerId) {
        return;
    }
    if (write === "update" && config === undefined) {
        return;
    }
    if (await isMirrorType(types, descriptor)) {
        throw forbidden(
            write === "create"
                ? `Only the owner may create a ${descriptor.label} here; the mirror makes them`
                : `Only the owner may change the configuration of a ${descriptor.label}; the mirror writes it`
        );
    }
}
