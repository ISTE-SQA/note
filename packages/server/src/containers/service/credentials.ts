import { sql } from "drizzle-orm";
import type { Actor } from "../../auth/principal.js";
import type { Database } from "../../db/index.js";
import { containers, type ContainerRow } from "../../db/schema.js";
import { badRequest, forbidden } from "../../http/errors.js";
import type { Logger } from "../../logger.js";
import type { SecretStore } from "../secrets.js";

/**
 * The credential half of a configured container (ADR 0010): stored apart from `config`, written by
 * its owner or its plugin's service and by nobody a grant names (ADR 0112), and destroyed rather than
 * trashed when the container is deleted (ADR 0123).
 *
 * A module of its own because these three rules are one policy about one store, and the container
 * service only has to call them at the right moments.
 */

/**
 * Stores the credential half of a configuration, if there is one and there is somewhere to put it.
 *
 * Refusing loudly when there is not is the point: a deployment with no secret store that silently
 * dropped the password would produce an account that exists, looks configured, and cannot log in.
 */
export async function writeSecrets(
    store: SecretStore | undefined,
    containerId: string,
    pluginId: string,
    secrets: Record<string, string | null>
): Promise<void> {
    if (Object.keys(secrets).length === 0) {
        return;
    }
    if (!store) {
        throw badRequest("This server cannot store credentials for containers");
    }
    await store.set(containerId, pluginId, secrets);
}

/**
 * **The configuration of a container that holds a credential is its owner's** (ADR 0112), and so
 * is the credential.
 *
 * A stored secret is used wherever the configuration beside it says: a mail account's password is
 * sent to `host`, a wiki's to `url`, a chat server's token to `url`. `edit` on the container was
 * enough to change any of those fields, and `SecretStore.set` leaves a credential that is not
 * mentioned alone — which is what lets an owner change a host without retyping a password, and
 * is exactly what let a collaborator point the owner's account at a server of their own and have
 * the owner's password delivered to it on the next pass. The same shape ADR 0112 closed elsewhere:
 * a grant meant as access carrying the owner's authority — here, their credential.
 *
 * So for a type that declares secrets, `config` and the secrets themselves are written by the
 * owner or by the plugin's own service, and by nobody a grant names. A **service** is exempt
 * because it is the thing the credential was given to: the mirror writes `lastCheckedAt` and a
 * refreshed token back through this same door, and a service has no ACL to be a grantee of. A type
 * with no secrets is untouched: a calendar event's dates and a file's metadata are ordinary content,
 * and `edit` is what editing content costs.
 */
export function assertMayConfigure(actor: Actor, row: ContainerRow, secrets: readonly string[]): void {
    if (typeof actor !== "string" || secrets.length === 0 || row.ownerId === actor) {
        return;
    }
    throw forbidden("Only the owner may change the configuration or credentials of this account");
}

/** Destroys the credentials held anywhere under a container. See {@link SecretStore.forget}. */
export async function forgetSecrets(
    db: Database,
    log: Logger,
    store: SecretStore | undefined,
    containerId: string
): Promise<void> {
    if (!store) {
        return;
    }
    const rows = await db.execute<{ id: string }>(sql`
        with recursive subtree as (
            select id from ${containers} where id = ${containerId}
            -- union, not union all, so a cycle in parent_id ends the walk (review M3); no depth cap,
            -- which would leave the credentials of whatever lies below it alive.
            union
            select c.id from ${containers} c join subtree on c.parent_id = subtree.id
        )
        select id from subtree
    `);
    const forgotten = await store.forget(rows.map((row) => row.id));
    if (forgotten > 0) {
        log.info({ containerId, forgotten }, "destroyed the credentials of a container being deleted");
    }
}
