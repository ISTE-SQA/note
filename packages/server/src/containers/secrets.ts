import { and, eq, inArray } from "drizzle-orm";
import type { Config } from "../config.js";
import { SecretBox } from "../crypto/secretbox.js";
import type { Database } from "../db/index.js";
import { containerSecrets } from "../db/schema.js";
import { badRequest } from "../http/errors.js";

/**
 * Credentials held on behalf of a container (ADR 0010): a mailbox password, a chat server's token.
 *
 * The access rule is not in here — it is in `AclService`, like every other access rule — but it is
 * worth stating next to the values: **no route returns one to a browser.** A user writes one and is
 * afterwards told only that it is set. The plugin's own service reads it, for its own containers.
 */
export class SecretStore {
    private readonly box: SecretBox;

    constructor(
        private readonly db: Database,
        config: Config
    ) {
        this.box = new SecretBox(config);
    }

    /**
     * Writes, replaces and deletes in one call: a value is a write, `null` is a delete, and a name that
     * is not mentioned is left alone. The last of those is what lets an account dialog be saved without
     * retyping the password every time.
     */
    async set(containerId: string, pluginId: string, secrets: Record<string, string | null>): Promise<void> {
        const removed = Object.keys(secrets).filter((name) => secrets[name] === null);
        if (removed.length > 0) {
            await this.db
                .delete(containerSecrets)
                .where(and(eq(containerSecrets.containerId, containerId), inArray(containerSecrets.name, removed)));
        }

        for (const [name, value] of Object.entries(secrets)) {
            if (value === null) {
                continue;
            }
            const { nonce, ciphertext } = this.box.seal(`${containerId}:${name}`, value);
            await this.db
                .insert(containerSecrets)
                .values({ containerId, name, pluginId, nonce, ciphertext })
                .onConflictDoUpdate({
                    target: [containerSecrets.containerId, containerSecrets.name],
                    set: { nonce, ciphertext, pluginId, updatedAt: new Date() }
                });
        }
    }

    /**
     * Destroys every credential held by a set of containers.
     *
     * **A secret is never in the trash** (ADR 0123). Deleting a mail account means the password too,
     * so this runs when the container is trashed rather than when it is finally purged — a week
     * during which "deleted" and "the credential is still sealed on the server" are both true is not
     * what the person was told. A restored account comes back needing to be signed into again, which
     * the confirmation says before any of it happens.
     *
     * Not a `set(name, null)` loop: the names are the plugin's and this has to work without knowing
     * them, including for a plugin that is no longer installed.
     */
    async forget(containerIds: readonly string[]): Promise<number> {
        if (containerIds.length === 0) {
            return 0;
        }
        const removed = await this.db
            .delete(containerSecrets)
            .where(inArray(containerSecrets.containerId, [...containerIds]))
            .returning({ name: containerSecrets.name });
        return removed.length;
    }

    /** Which names are set. The most a user is ever told about their own stored credentials. */
    async names(containerId: string): Promise<string[]> {
        const rows = await this.db
            .select({ name: containerSecrets.name })
            .from(containerSecrets)
            .where(eq(containerSecrets.containerId, containerId));
        return rows.map((row) => row.name).sort();
    }

    /**
     * The values, for the plugin that owns them.
     *
     * A row belonging to another plugin is skipped rather than refused: a plugin replaced by one that
     * declares the same container types would otherwise inherit credentials never given to it, and the
     * honest answer to "what secrets do you have here" is then "none".
     */
    async values(containerId: string, pluginId: string): Promise<Record<string, string>> {
        const rows = await this.db
            .select()
            .from(containerSecrets)
            .where(and(eq(containerSecrets.containerId, containerId), eq(containerSecrets.pluginId, pluginId)));

        const result: Record<string, string> = {};
        for (const row of rows) {
            const value = this.box.open(`${containerId}:${row.name}`, row);
            if (value !== undefined) {
                result[row.name] = value;
            }
        }
        return result;
    }
}

/**
 * Splits a submitted configuration into the part stored in the clear and the part that is not,
 * according to the type's declared `secrets` list.
 *
 * This runs on the way *in*, before anything is written, and that ordering is the property that
 * matters: a password never reaches `container.config`, so it cannot be returned by the routes that
 * return containers, so no later change to those routes can leak one.
 */
export function splitSecrets(
    config: Record<string, unknown> | null,
    secretNames: readonly string[]
): { config: Record<string, unknown> | null; secrets: Record<string, string | null> } {
    if (!config || secretNames.length === 0) {
        return { config, secrets: {} };
    }
    const plain: Record<string, unknown> = {};
    const secrets: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(config)) {
        if (!secretNames.includes(key)) {
            plain[key] = value;
            continue;
        }
        if (value === null) {
            secrets[key] = null;
        } else if (typeof value === "string") {
            // An empty string means "leave the stored one alone" — what an untouched password field
            // submits. Clearing one is `null`, explicitly.
            if (value.length > 0) {
                secrets[key] = value;
            }
        } else if (value !== undefined) {
            throw badRequest(`Secret ${key} must be a string`);
        }
    }
    return { config: plain, secrets };
}
