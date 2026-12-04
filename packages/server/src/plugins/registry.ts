import {
    type Plugin,
    type PluginBundle,
    type PluginChange,
    type PluginManifest,
    type PluginRpcEnvelope,
    type PluginRuntime,
    type PluginServiceToken
} from "@note/protocol";
import { and, eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ServicePrincipal } from "../auth/principal.js";
import { generateOpaqueToken, hashOpaqueToken } from "../auth/tokens.js";
import type { Database } from "../db/index.js";
import { pluginUserSettings, plugins, type PluginRow } from "../db/schema.js";
import type { SecretBox } from "../crypto/secretbox.js";
import { AppError, badRequest, conflict, notFound } from "../http/errors.js";
import type { Logger } from "../logger.js";
import type { PluginBundleCopy } from "./bundle-copy.js";
import { fetchBuild, type FetchedBuild } from "./fetch-build.js";
import { manifestOf } from "./manifest.js";
import { fetchCapped, type FetchedResource, type FetchLimits, type FetchLike } from "./http.js";
import { checkSuccession, storedSignature, type VerifiedSignature } from "./signature.js";

/** How `install` may treat an installation that exists. */
export interface InstallOptions {
    /** `plugins:sync` only: move an installation of the same id from another URL here. */
    move?: boolean;
    /** The fingerprint of the only key the build may be signed with. */
    expect?: string;
    /** Do nothing when the installation already holds exactly this build from this URL. */
    unlessSame?: boolean;
}

/**
 * The plugin registry. Installing a plugin means fetching `<url>/plugin.json`,
 * validating it, and remembering it — nothing is executed and nothing is downloaded eagerly. From
 * then on the browser sees the plugin only through this platform's origin, which is what keeps
 * `connect-src 'self'` true.
 *
 * The manifest arrives over the network from a machine the platform does not control, so it is
 * treated as hostile input at every step: capped, deadlined, schema-validated, and never used to
 * build a URL that is not rooted at the plugin's own base.
 */

/**
 * How long the platform waits for a plugin service to carry out an action.
 *
 * It was ten seconds, which is generous for an SMTP send and far too short for fetching a page of
 * somebody else's chat: a hundred messages, each a container and a body, plus the attachments, behind
 * whatever the upstream's rate limiter makes the service wait for. The action finished and the reply
 * went nowhere, because the platform had already answered 500. Two minutes still surfaces a hung service
 * as an error, and matches the longest upstream call a service makes (an upload).
 */
const rpcTimeoutMs = 120_000;

/**
 * Service tokens live in their own namespace so that a bearer header can be routed to the right
 * verifier by looking at it, without trying one credential and falling back to the other.
 */
export const serviceTokenPrefix = "note_svc_";

export interface PluginChangeEvent {
    pluginId: string;
    change: PluginChange;
    registryVersion: number;
}

/** Installed plugins: their manifests, settings, service tokens, and the refresh from their origins. */
export class PluginRegistry {
    /** Set by the app once the WebSocket gateway exists, mirroring `ContainerService.onChange`. */
    onChange: ((event: PluginChangeEvent) => void) | undefined;

    /**
     * The platform's copy of every bundle (ADR 0233), set by whoever owns the object store. Absent in
     * tests that have none, where the proxy serves from the origin as it always did.
     */
    bundleCopy: PluginBundleCopy | undefined;

    /**
     * The sweep in flight, so a burst of stale-asset 404s costs one pass over the origins rather than
     * one per request. A rebuild invalidates every plugin at once — they all bundle `editor-document`
     * — so the burst is the normal case, not the pathological one.
     */
    private sweep: Promise<number> | undefined;
    /** When the last sweep *started*, which is what the reactive path's cooldown is measured against. */
    private sweptAt = 0;
    /** `plugin id → version` last refused by a sweep, so a refusal is logged once and not every tick. */
    private readonly refused = new Map<string, string>();

    constructor(
        private readonly db: Database,
        private readonly log: Logger,
        /** Injected so tests can point the registry at a fixture origin — or at nothing at all. */
        private readonly fetchImpl: FetchLike = fetch,
        /**
         * Seals the copy of the service token the platform presents when it calls a plugin back
         * (ADR 0010). Optional: without it a plugin can still be installed, authenticated and served —
         * only the outbound direction is unavailable, which is the failure a deployment with no key
         * configured should have.
         */
        private readonly box?: SecretBox,
        /**
         * `PLUGIN_SERVICE_TOKEN_TTL_DAYS`. Zero — the default — mints tokens that never lapse, which
         * is what every deployment predating the setting has and what a development checkout wants.
         */
        private readonly serviceTokenTtlDays: number = 0
    ) {}

    // --- reads ---------------------------------------------------------------------------------------

    /** `userId` decides only whose `userSettings` come back; the rest of the row is the same for all. */
    async list(userId?: string): Promise<Plugin[]> {
        const rows = await this.db.select().from(plugins).orderBy(plugins.id);
        const mine = userId ? await this.allUserSettings(userId) : {};
        return rows.map((row) => toDto(row, mine[row.id]));
    }

    async get(id: string, userId?: string): Promise<Plugin> {
        return toDto(await this.row(id), userId ? await this.userSettings(userId, id) : {});
    }

    async row(id: string): Promise<PluginRow> {
        const [row] = await this.db.select().from(plugins).where(eq(plugins.id, id)).limit(1);
        if (!row) {
            throw notFound("No such plugin");
        }
        return row;
    }

    /**
     * The one door to a plugin's origin, so the injected `fetch` is injected exactly once. The asset
     * proxy goes through here rather than reaching for the global.
     */
    async fetchFromOrigin(url: string, limits: FetchLimits): Promise<FetchedResource> {
        return fetchCapped(this.fetchImpl, url, limits);
    }

    /** Enabled plugins only. A disabled plugin contributes nothing to any running client. */
    async enabledRows(): Promise<PluginRow[]> {
        return this.db.select().from(plugins).where(eq(plugins.enabled, true)).orderBy(plugins.createdAt, plugins.id);
    }

    /**
     * What the client loads. Asset paths are rewritten to the proxy here and nowhere else, so the
     * proxy's URL layout stays an implementation detail of the server.
     */
    /**
     * What the shell mounts, for one user. Their own settings ride along with the installation's so
     * that a plugin has both the moment it loads, rather than asking for the half that is theirs.
     */
    async runtime(userId: string): Promise<PluginRuntime[]> {
        const rows = await this.enabledRows();
        const mine = await this.allUserSettings(userId);
        return rows.map((row) => {
            const manifest = manifestOf(row);
            return {
                id: row.id,
                version: row.version,
                name: manifest.name,
                icon: manifest.icon,
                entry: manifest.frontend ? assetUrl(row.id, manifest.frontend.entry) : null,
                css: (manifest.frontend?.css ?? []).map((path) => assetUrl(row.id, path)),
                containerTypes: manifest.containerTypes,
                // Which platform types this bundle draws, and which of the platform's own routes it
                // may call as the user (ADR 0052). Both are declarations the shell enforces.
                renders: manifest.renders,
                platformApi: manifest.platform?.api ?? [],
                platformChannels: manifest.platform?.channels ?? [],
                platformPreferences: manifest.platform?.preferences ?? [],
                // Published to the client because the desktop app is what reads it: it is the thing
                // that discovers there is no server, and it needs to know which actions may wait.
                deferrable: manifest.backend?.deferrable ?? [],
                settings: row.settings,
                userSettings: mine[row.id] ?? {},
                ...(manifest.settings?.userSchema && { userSchema: manifest.settings.userSchema })
            };
        });
    }

    /**
     * What each enabled plugin's bundle is made of, for a cache deciding whether it has to look
     * (ADR 0102).
     *
     * The fingerprint is over the **proxied paths, in the order they are returned**, so "the
     * fingerprint matches" means "the list I would have been given is the list I already have", with
     * nothing to interpret. A bundler content-hashes what it emits and the hashes are in these paths,
     * so a rebuilt plugin fingerprints differently even when its declared version did not move — which
     * is the case a version string cannot see and the one a development box produces all day.
     *
     * `withFiles` names the plugins whose paths are wanted. It is a list rather than a flag because
     * the point of the route is to *not* send a thousand paths to a caller that already has them: the
     * ordinary answer is fifteen fingerprints, and the file lists come back only for what moved.
     */
    async bundles(withFiles: readonly string[] = []): Promise<PluginBundle[]> {
        const wanted = new Set(withFiles);
        const rows = await this.enabledRows();
        return rows.flatMap((row) => {
            const frontend = manifestOf(row).frontend;
            if (!frontend?.entry) {
                // Backend-only, or a plugin with no frontend at all. There is no bundle to copy, and
                // an entry of `null` in this list would be a thing every caller has to skip.
                return [];
            }
            // The entry first and deduplicated: a manifest that lists its entry among its files is
            // not wrong, and the same path twice would be one more fetch and a different fingerprint
            // for the same bundle.
            const named = [...(frontend.files ?? []), ...(frontend.css ?? [])];
            const files = [...new Set([frontend.entry, ...named])].map((file) => assetUrl(row.id, file));
            return [
                {
                    id: row.id,
                    name: manifestOf(row).name,
                    version: row.version,
                    fingerprint: fingerprintOf(files),
                    // `files`, and not `css` as well: a stylesheet is one more thing the entry pulls
                    // in, where `files` is the bundler saying *this is all of it*. Only the second is
                    // footing for calling a path that is not in the list superseded — a plugin that
                    // named its stylesheet and nothing else has lazy chunks nobody declared, and
                    // pruning against that list would delete them.
                    declared: (frontend.files ?? []).length > 0,
                    ...(wanted.has(row.id) && { files })
                }
            ];
        });
    }

    /**
     * Derived, never stored: the epoch **millisecond** of the newest row, or 0 when nothing is
     * installed. A stored counter would need its own transaction and would drift the moment a row was
     * touched by anything else; `max(updated_at)` cannot.
     *
     * Milliseconds, and it used to be seconds. A rebuild of a shared package re-hashes every plugin
     * and the sweep adopts them as their builds land, so two adoptions inside one second is the
     * ordinary case — and they announced the same number. Everything that keys on this number reads
     * an unchanged one as "nothing happened": the desktop app's gateway did not tell its plugin copy,
     * whose last pass had already written that number down beside the file lists from before the
     * second build, so that plugin's new code never reached the machine. `updated_at` is written from
     * a JavaScript `Date`, so a millisecond is the finest grain it has.
     */
    async registryVersion(): Promise<number> {
        const rows = await this.db.execute<{ version: number | null }>(
            sql`select floor(extract(epoch from max(${plugins.updatedAt})) * 1000)::float8 as version from ${plugins}`
        );
        return rows[0]?.version ?? 0;
    }

    // --- mutations -----------------------------------------------------------------------------------

    /**
     * Installs the plugin served at `url`, or re-installs one already installed from there, pinning the
     * key its build is signed with (ADR 0233). Installing is an administrator's act, so it may change the
     * pinned key; `expect` makes it refuse any key but the one named.
     *
     * `move` is for `plugins:sync` and nothing else: it lets the deployment move a first-party plugin
     * it installed to the URL that now serves it (ADR 0233), keeping whether it is enabled. The route
     * never passes it, so through the API an id installed from elsewhere is still refused. `unlessSame`
     * makes it a no-op when the installation already holds exactly this build from this URL.
     */
    async install(url: string, enabled = true, options: InstallOptions = {}): Promise<Plugin> {
        const base = normaliseUrl(url);
        const build = await fetchBuild(this.fetchImpl, base);
        const { manifest, signature } = build;

        const [existing] = await this.db.select().from(plugins).where(eq(plugins.id, manifest.id)).limit(1);
        await this.checkInstall(base, manifest.id, existing, options.move === true);
        checkSuccession(manifest.id, signature, {
            held: storedSignature(existing?.signature ?? null),
            installed: existing !== undefined,
            ...(options.expect && { expect: options.expect }),
            reinstall: true
        });
        if (options.unlessSame && existing && isSameBuild(existing, base, build)) {
            return toDto(existing);
        }

        const copied = await this.bundleCopy?.keep(manifest.id, base, manifest, versionOf(manifest), signature?.files);
        if (signature && copied === false) {
            throw badRequest(`${manifest.id}: its signed bundle could not be copied, so it is not installed`);
        }
        const keepEnabled = options.move && existing ? existing.enabled : enabled;
        const values = { url: base, version: versionOf(manifest), manifest, signature: signature?.file ?? null };
        const [row] = await this.db
            .insert(plugins)
            .values({ id: manifest.id, ...values, enabled: keepEnabled, settings: {} })
            .onConflictDoUpdate({
                target: plugins.id,
                set: { ...values, enabled: keepEnabled, updatedAt: new Date() }
            })
            .returning();

        this.log.info({ pluginId: manifest.id, url: base, signedBy: signature?.fingerprint }, "installed a plugin");
        if (existing) {
            await this.bundleCopy?.prune(manifest.id, [manifestOf(existing), manifest]);
        }
        return this.announce(row!, existing ? "upgraded" : "installed");
    }

    /** The two refusals that keep one id to one URL and one URL to one id. */
    private async checkInstall(base: string, id: string, existing: PluginRow | undefined, move: boolean) {
        if (existing && existing.url !== base && !move) {
            // Two origins claiming one id would silently take over each other's containers. Moving a
            // plugin to a new URL is an uninstall followed by an install, and that is deliberate.
            throw conflict(`Plugin ${id} is already installed from ${existing.url}`);
        }
        const [atUrl] = await this.db.select().from(plugins).where(eq(plugins.url, base)).limit(1);
        if (atUrl && atUrl.id !== id) {
            // The origin renamed itself. Refuse rather than let the unique index surface as a 500 —
            // and rather than quietly stranding every container the old id created.
            throw conflict(`${base} is already installed as ${atUrl.id}, which now calls itself ${id}`);
        }
    }

    /**
     * Re-reads every enabled plugin's manifest from its origin and adopts the ones that have changed.
     *
     * **This is the only upgrade path, and nobody asks for it** (ADR 0102). There was a refresh button
     * and a route behind it; both are gone, because "the origin has a newer build" has no answer other
     * than "take it". The clock (`PLUGIN_AUTO_REFRESH_MS`) and the asset proxy's stale-entry signal are
     * what call this. It writes **only** when the manifest actually differs, so a sweep that finds
     * nothing is silent rather than an `updatedAt` bump that tells every connected browser to tear its
     * plugins down and load them again.
     *
     * **Why a manifest comparison catches everything.** A plugin's bundle is content-hashed and the
     * hash is *in* the manifest — `frontend.entry` is `/assets/index-BQIjMPTe.js` — so a rebuild
     * changes the manifest even when not a word of the manifest source changed. That makes one check
     * cover both ways a registration goes stale: the loud one, where the entry 404s because the file
     * it names has been deleted, and the quiet one, where every asset resolves and a *field* has moved
     * underneath — a renamed flag defaulting back to `false`, a container type gaining a capability —
     * which nothing else in the system notices at all.
     *
     * Origins are read concurrently and a failure is per-plugin: an origin that is still starting up,
     * or gone for good, must leave the other plugins' registrations alone and must never throw into a
     * caller that was only serving an asset.
     *
     * `minIntervalMs` is a floor for callers that fire on traffic rather than on a clock — see the
     * asset proxy. Returns how many plugins were adopted.
     */
    async syncFromOrigins(reason: string, minIntervalMs = 0): Promise<number> {
        if (minIntervalMs > 0 && Date.now() - this.sweptAt < minIntervalMs) {
            return 0;
        }
        this.sweep ??= this.runSweep(reason).finally(() => {
            this.sweep = undefined;
        });
        return this.sweep;
    }

    private async runSweep(reason: string): Promise<number> {
        this.sweptAt = Date.now();
        const rows = await this.enabledRows();
        const adopted = await Promise.all(rows.map(async (row) => this.resync(row)));
        const changed = adopted.filter(Boolean).length;
        if (changed > 0) {
            this.log.info({ reason, changed, checked: rows.length }, "adopted rebuilt plugins from their origins");
        }
        return changed;
    }

    /** One plugin's half of {@link syncFromOrigins}. Never throws. */
    private async resync(row: PluginRow): Promise<boolean> {
        let build: FetchedBuild;
        try {
            build = await fetchBuild(this.fetchImpl, row.url);
        } catch (error) {
            // Debug, not warn: an origin that is down is the normal state of a development checkout
            // between `npm run dev` starting the server and the plugin build finishing, and a warning
            // per plugin per tick would be the loudest thing in the log. A signature that does not
            // verify lands here too, and is kept out exactly as an unreadable manifest is.
            this.log.debug({ err: error, pluginId: row.id }, "could not re-read a plugin build; keeping the old one");
            return false;
        }
        const { manifest } = build;
        if (manifest.id !== row.id) {
            // The same refusal `install` makes, for the same reason: adopting this would strand every
            // container the old id created. It needs an administrator, so it is a warning.
            this.log.warn(
                { pluginId: row.id, claims: manifest.id, url: row.url },
                "a plugin origin now claims a different id; leaving the installation alone"
            );
            return false;
        }
        const held = storedSignature(row.signature);
        if (isDeepStrictEqual(manifest, manifestOf(row))) {
            // Unchanged, and still the moment to check the copy: an installation that predates it, or
            // whose last fill failed, is filled here on the first sweep that can.
            await this.bundleCopy?.keep(row.id, row.url, manifest, row.version, held?.files);
            return false;
        }
        return this.adopt(row, build, held);
    }

    /**
     * Adopts a rebuilt plugin: checked against the key the installation is pinned to (ADR 0233), copied
     * before the row names it so no browser is sent to a file the copy lacks, then written and announced.
     */
    private async adopt(row: PluginRow, { manifest, signature }: FetchedBuild, held?: VerifiedSignature) {
        try {
            checkSuccession(row.id, signature, { held, installed: true, reinstall: false });
        } catch (error) {
            this.warnOnce(row.id, versionOf(manifest), error, "refused a plugin build its installation does not trust");
            return false;
        }
        const copied = await this.bundleCopy?.keep(row.id, row.url, manifest, versionOf(manifest), signature?.files);
        if (signature && copied === false) {
            return false;
        }
        const [updated] = await this.db
            .update(plugins)
            .set({ version: versionOf(manifest), manifest, signature: signature?.file ?? null, updatedAt: new Date() })
            .where(eq(plugins.id, row.id))
            .returning();
        this.log.info(
            { pluginId: row.id, from: row.version, to: versionOf(manifest) },
            "a plugin origin had a newer build"
        );
        // The previous generation stays: a browser that loaded its entry may still import its chunks.
        await this.bundleCopy?.prune(row.id, [manifestOf(row), manifest]);
        await this.announce(updated!, "upgraded");
        return true;
    }

    /** A refusal logged once per plugin and build, not once per sweep. */
    private warnOnce(pluginId: string, version: string, error: unknown, message: string): void {
        if (this.refused.get(pluginId) !== version) {
            this.refused.set(pluginId, version);
            this.log.warn({ err: error, pluginId, version }, message);
        }
    }

    async setEnabled(id: string, enabled: boolean): Promise<Plugin> {
        const [row] = await this.db
            .update(plugins)
            .set({ enabled, updatedAt: new Date() })
            .where(eq(plugins.id, id))
            .returning();
        if (!row) {
            throw notFound("No such plugin");
        }
        return this.announce(row, enabled ? "enabled" : "disabled");
    }

    async setSettings(id: string, settings: Record<string, unknown>): Promise<Plugin> {
        const [row] = await this.db
            .update(plugins)
            .set({ settings, updatedAt: new Date() })
            .where(eq(plugins.id, id))
            .returning();
        if (!row) {
            throw notFound("No such plugin");
        }
        return this.announce(row, "configured");
    }

    /** One user's own settings for one plugin, empty for a user who has never touched them. */
    async userSettings(userId: string, pluginId: string): Promise<Record<string, unknown>> {
        const [row] = await this.db
            .select({ settings: pluginUserSettings.settings })
            .from(pluginUserSettings)
            .where(and(eq(pluginUserSettings.userId, userId), eq(pluginUserSettings.pluginId, pluginId)))
            .limit(1);
        return row?.settings ?? {};
    }

    /** Every plugin's settings for this user, keyed by plugin id — what the shell hands the runtime. */
    async allUserSettings(userId: string): Promise<Record<string, Record<string, unknown>>> {
        const rows = await this.db
            .select({ pluginId: pluginUserSettings.pluginId, settings: pluginUserSettings.settings })
            .from(pluginUserSettings)
            .where(eq(pluginUserSettings.userId, userId));
        return Object.fromEntries(rows.map((row) => [row.pluginId, row.settings]));
    }

    /**
     * Replaces one user's settings for one plugin.
     *
     * Upserted rather than inserted-or-updated in two steps: two tabs saving at once would otherwise
     * race on the insert, and the loser would see a primary key violation for having agreed with the
     * winner.
     */
    async setUserSettings(
        userId: string,
        pluginId: string,
        settings: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
        await this.get(pluginId);
        await this.db
            .insert(pluginUserSettings)
            .values({ userId, pluginId, settings })
            .onConflictDoUpdate({
                target: [pluginUserSettings.userId, pluginUserSettings.pluginId],
                set: { settings, updatedAt: new Date() }
            });
        return settings;
    }

    async uninstall(id: string): Promise<void> {
        const [row] = await this.db.delete(plugins).where(eq(plugins.id, id)).returning();
        if (!row) {
            throw notFound("No such plugin");
        }
        // Containers created by this plugin are deliberately left alone: uninstalling a viewer must
        // not destroy the data it was viewing. They render as "unknown type" until it comes back.
        this.log.info({ pluginId: id }, "uninstalled a plugin");
        await this.bundleCopy?.prune(id, []);
        await this.announce(row, "removed");
    }

    // --- service tokens ------------------------------------------------------------------------------

    /**
     * Issues the plugin service's credential. Only the hash is stored, so re-issuing is the only way
     * to recover a lost token — and it invalidates the old one, which is the right default.
     */
    async issueServiceToken(id: string): Promise<PluginServiceToken> {
        await this.row(id);
        const token = `${serviceTokenPrefix}${generateOpaqueToken()}`;
        const sealed = this.box?.seal(`plugin:${id}`, token);
        const expiresAt =
            this.serviceTokenTtlDays > 0 ? new Date(Date.now() + this.serviceTokenTtlDays * 24 * 3600_000) : null;
        const [row] = await this.db
            .update(plugins)
            .set({
                serviceTokenHash: hashOpaqueToken(token),
                serviceTokenNonce: sealed?.nonce ?? null,
                serviceTokenCipher: sealed?.ciphertext ?? null,
                serviceTokenExpiresAt: expiresAt,
                updatedAt: new Date()
            })
            .where(eq(plugins.id, id))
            .returning();

        this.log.info({ pluginId: id, expiresAt }, "issued a plugin service token");
        return {
            pluginId: row!.id,
            token,
            issuedAt: row!.updatedAt.toISOString(),
            expiresAt: expiresAt?.toISOString() ?? null
        };
    }

    /**
     * Resolves a bearer token to the service it belongs to. The lookup is by hash, so a token that is
     * not in the table simply matches nothing — there is no separate "does this plugin exist" probe.
     */
    async authenticateService(token: string): Promise<ServicePrincipal | undefined> {
        if (!token.startsWith(serviceTokenPrefix)) {
            return undefined;
        }
        const [row] = await this.db
            .select()
            .from(plugins)
            .where(eq(plugins.serviceTokenHash, hashOpaqueToken(token)))
            .limit(1);
        if (!row || !row.enabled) {
            return undefined;
        }
        if (row.serviceTokenExpiresAt && row.serviceTokenExpiresAt.getTime() <= Date.now()) {
            // Logged rather than silent: a service whose token lapsed fails every call at once, and
            // "it stopped working overnight" should be answerable from this line rather than from a
            // bisect. Re-issuing is one admin request.
            this.log.warn({ pluginId: row.id }, "refused an expired plugin service token");
            return undefined;
        }
        const manifest = manifestOf(row);
        return {
            pluginId: row.id,
            containerTypes: manifest.containerTypes.map((type) => type.type),
            events: manifest.backend?.events ?? []
        };
    }

    // --- calling a plugin service (ADR 0010) ---------------------------------------------------------

    /**
     * Forwards an action to the plugin's own service and returns what it answered.
     *
     * This is the direction the plugin-service design left out. A plugin's frontend cannot reach its
     * service — `connect-src 'self'` — and the service's socket only carries events the other way, so
     * "send this mail" had nowhere to go. The platform makes the call, having already established who is asking and
     * what they may do.
     *
     * The service authenticates it by the one credential the two ends share: its own service token,
     * which the platform holds sealed and presents here. A service that receives a call it cannot
     * authenticate should refuse it — the token is the whole proof.
     */
    async callBackend(pluginId: string, envelope: PluginRpcEnvelope): Promise<unknown> {
        const row = await this.row(pluginId);
        if (!row.enabled) {
            throw badRequest("That plugin is disabled");
        }
        const manifest = manifestOf(row);
        if (!manifest.backend) {
            throw badRequest("That plugin has no service to call");
        }
        const token = this.serviceTokenOf(row);
        if (!token) {
            throw badRequest("That plugin has no service token; issue one before calling it");
        }

        let response: Response;
        try {
            // No `baseUrl` means the backend is where the plugin was installed from (ADR 0233).
            const base = manifest.backend.baseUrl ?? row.url;
            response = await this.fetchImpl(`${base.replace(/\/$/, "")}/rpc`, {
                method: "POST",
                redirect: "error",
                headers: {
                    "content-type": "application/json",
                    accept: "application/json",
                    authorization: `Bearer ${token}`
                },
                body: JSON.stringify(envelope),
                signal: AbortSignal.timeout(rpcTimeoutMs)
            });
        } catch (error) {
            // Whose fault it is matters to whoever reads this, so say it: the platform is up, the
            // plugin's service is not.
            throw new AppError("internal", `The ${pluginId} service did not answer`, { cause: error });
        }

        const text = await response.text();
        if (!response.ok) {
            this.log.warn({ pluginId, status: response.status }, "a plugin service refused an action");
            /*
             * A 404 from `serveRpc` is `unknown_action` and means something specific: this service has
             * no handler by that name. For a capability that is a fact about *where* it is
             * implemented — a capability may live in a browser, and the server has no page — so the
             * caller should stop rather than try again. "Refused that action" reads as a fault and
             * invites a retry; the agent's own documentation has claimed since ADR 0035 that this
             * sentence exists, and until 2026-08-24 it did not: a run asked `table.fromCells` for a
             * table it had just made, was told the service refused it, and reached for
             * `edit_container` next.
             */
            throw new AppError(
                "internal",
                response.status === 404
                    ? `The ${pluginId} service does not implement ${envelope.action}. It may exist only in the browser, where this cannot reach it.`
                    : `The ${pluginId} service refused that action`
            );
        }
        if (!text) {
            return undefined;
        }
        try {
            return (JSON.parse(text) as { result?: unknown }).result;
        } catch {
            throw new AppError("internal", `The ${pluginId} service answered with something that is not JSON`);
        }
    }

    /** The plaintext service token, if one was issued while a key was configured. */
    private serviceTokenOf(row: PluginRow): string | undefined {
        if (!this.box || !row.serviceTokenNonce || !row.serviceTokenCipher) {
            return undefined;
        }
        return this.box.open(`plugin:${row.id}`, {
            nonce: row.serviceTokenNonce,
            ciphertext: row.serviceTokenCipher
        });
    }

    // --- bootstrap -----------------------------------------------------------------------------------

    /**
     * Installs the URLs from `PLUGIN_BOOTSTRAP_URLS` that are not installed yet. Failures are logged
     * and swallowed: a plugin origin that is still starting up (or gone for good) must never be able
     * to stop the platform from booting. Installs run concurrently so the boot delay is one timeout,
     * not one per URL.
     */
    async bootstrap(urls: readonly string[]): Promise<void> {
        if (urls.length === 0) {
            return;
        }
        const installed = new Set((await this.db.select({ url: plugins.url }).from(plugins)).map((row) => row.url));
        await Promise.all(
            urls
                .map(normaliseUrl)
                .filter((url) => !installed.has(url))
                .map(async (url) => {
                    try {
                        await this.install(url);
                    } catch (error) {
                        this.log.warn({ err: error, url }, "could not bootstrap a plugin; continuing without it");
                    }
                })
        );
    }

    // --- internals -----------------------------------------------------------------------------------

    private async announce(row: PluginRow, change: PluginChange): Promise<Plugin> {
        const registryVersion = await this.registryVersion();
        this.onChange?.({ pluginId: row.id, change, registryVersion });
        return toDto(row);
    }
}

/**
 * What an installation is at: the version its build wrote, or a digest of the manifest when the build
 * wrote none (ADR 0102).
 *
 * The fallback is the manifest rather than nothing because the manifest names content-hashed files, so
 * its digest moves whenever a bundle does — the same property the build's own digest has, for a
 * plugin built by something other than `scripts/vite-note-plugin.mjs`. Never a string a person picks.
 */
function versionOf(manifest: PluginManifest): string {
    return manifest.version ?? createHash("sha256").update(JSON.stringify(manifest)).digest("hex").slice(0, 16);
}

/**
 * A short digest of a bundle's paths. Short on purpose: it is compared, never inverted, and a cache
 * that keeps one of these per plugin between launches should not carry sixty-four characters to say
 * what sixteen say. Truncating sha256 to 64 bits leaves a collision the wrong side of never for
 * fifteen bundles, and a collision here costs a file check that was skipped, not a wrong answer.
 */
function fingerprintOf(files: readonly string[]): string {
    return createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 16);
}

/** `/api/plugins/:id/assets/...` — root-relative, so `import()` resolves it against this origin. */
function assetUrl(pluginId: string, path: string): string {
    return `/api/plugins/${encodeURIComponent(pluginId)}/assets${path}`;
}

/**
 * Trailing slashes are stripped so `https://x/` and `https://x` are one plugin rather than two, and
 * so `${url}${path}` is unambiguous everywhere else.
 */
function normaliseUrl(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw badRequest(`Not a valid plugin URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw badRequest("Plugin URLs must be http or https");
    }
    return parsed.toString().replace(/\/+$/, "");
}

/** Who signed the installed build, for the admin page; null for an unsigned plugin (ADR 0233). */
function publisherOf(row: PluginRow): Plugin["publisher"] {
    const signature = storedSignature(row.signature);
    return signature ? { fingerprint: signature.fingerprint, signedAt: signature.signedAt } : null;
}

/** Whether an installation already holds exactly this build, from this URL, signed the same way. */
function isSameBuild(row: PluginRow, base: string, build: FetchedBuild): boolean {
    return (
        row.url === base &&
        isDeepStrictEqual(manifestOf(row), build.manifest) &&
        isDeepStrictEqual(row.signature ?? null, build.signature?.file ?? null)
    );
}

function toDto(row: PluginRow, userSettings: Record<string, unknown> = {}): Plugin {
    return {
        id: row.id,
        url: row.url,
        version: row.version,
        enabled: row.enabled,
        manifest: manifestOf(row),
        hasServiceToken: row.serviceTokenHash !== null,
        publisher: publisherOf(row),
        settings: row.settings,
        userSettings,
        installedAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString()
    };
}
