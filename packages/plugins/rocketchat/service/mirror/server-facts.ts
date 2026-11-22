import { configOf, type Container } from "@note/protocol";
import { doing } from "../heap-watch.js";
import type { ChatSource } from "../source.js";
import { fileSafety, same, type MirrorIo } from "./platform.js";

/**
 * What a RocketChat server says about itself, kept on its container for the browser to read: its
 * editing rule, its address, what it takes as an attachment, its slash commands, who this account is —
 * and its custom emoji, mirrored to blobs like the faces are.
 *
 * A module of its own because it is asked once per full pass, after the people (`ChatMirror.meetSpeakers`),
 * and touches nothing but the server container.
 */

/** One custom emoji as the server container holds it (`ChatMirror.syncCustomEmoji`). */
interface CustomEmojiEntry {
    id: string;
    blobId: string;
    aliases?: string[];
    updatedAt: string;
}

function readCustomEmojiConfig(value: unknown): Record<string, CustomEmojiEntry> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {};
    }
    const out: Record<string, CustomEmojiEntry> = {};
    for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
        const entry = (raw ?? {}) as Partial<CustomEmojiEntry>;
        if (typeof entry.id === "string" && typeof entry.blobId === "string") {
            out[name] = {
                id: entry.id,
                blobId: entry.blobId,
                ...(Array.isArray(entry.aliases)
                    ? { aliases: entry.aliases.filter((a) => typeof a === "string") }
                    : {}),
                updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : ""
            };
        }
    }
    return out;
}

/**
 * What the server says about itself, kept on the server container so the browser can read it.
 *
 * Two settings, one request. The composer offers "↑ to correct what you just said" only where that
 * will work, and whether it will is a *setting of somebody else's server*; a quote is a link that
 * only becomes a quote when it is built on that server's own address. The browser can ask for
 * neither: plugin code is same-origin and this server is not (D4). So both are mirrored, like
 * everything else the browser needs to know about upstream.
 *
 * The third thing written here is **who this account is**, which is not a setting of the server
 * but is the same kind of fact: the browser has to know whose messages are its own in order to
 * offer the correction at all, and a token account has no username in its config to read it from.
 *
 * Written only when something has changed, for the reason `read` gives: an update writes a
 * revision and wakes every browser watching this tree, and this runs on every pass.
 */
export async function syncSettings(
    io: MirrorIo,
    source: ChatSource,
    serverId: string,
    asked: string | undefined,
    askedId?: string
): Promise<void> {
    let settings: Awaited<ReturnType<ChatSource["serverSettings"]>>;
    try {
        settings = await source.serverSettings();
    } catch {
        // A pass that mirrored a hundred messages must not fail over a settings lookup.
        return;
    }
    // The slash commands this account can run (ADR 0231), for the composer and the agent. A list
    // that could not be read keeps the last one rather than emptying the menu for a pass.
    const commands = await source.commands?.().catch(() => undefined);
    const server = await io.client.getContainer(serverId);
    const config = configOf(server);
    const self = asked ?? config.selfUsername;
    const selfId = askedId ?? config.selfUserId;
    const current = (config.editing ?? {}) as { allowed?: unknown; minutes?: unknown };
    const unchanged =
        current.allowed === settings.editing.allowed &&
        current.minutes === settings.editing.minutes &&
        config.siteUrl === settings.siteUrl &&
        config.selfUsername === self &&
        config.selfUserId === selfId &&
        // Compared structurally, for the reason `same` gives: `uploads` is built here as
        // `{ allow, deny }` and stored by Postgres as `{ deny, allow }`, so comparing the two as
        // text was false on every pass — and this container is one this service also *listens*
        // to, which turned the write that followed into a mirror triggering itself forever.
        same(config.uploads, settings.uploads) &&
        (commands === undefined || same(config.commands, commands));
    if (unchanged) {
        return;
    }
    await io.client.updateContainer(serverId, {
        config: {
            ...config,
            editing: settings.editing,
            siteUrl: settings.siteUrl,
            ...(self ? { selfUsername: self } : {}),
            // Which messages are this account's by the id RocketChat never changes: a handle
            // goes stale the day the account is renamed, and with it every Edit (`isMine`).
            ...(selfId ? { selfUserId: selfId } : {}),
            // What this server will take as an attachment, so the composer negotiates an export
            // it can actually upload rather than one `rooms.media` answers 400 to.
            uploads: settings.uploads,
            ...(commands !== undefined ? { commands } : {})
        }
    });
}

/**
 * The server's custom emoji, mirrored to blobs on the server container like the faces are
 * (`syncAvatars`), and listed in `config.customEmoji` as `name → { id, blobId, aliases, updatedAt }`.
 *
 * RocketChat draws `:partyparrot:` from `/emoji-custom/partyparrot.gif` on its own host, which the
 * browser here may not ask for (`img-src 'self'`); stored as blobs they are same-origin, cached by
 * the desktop and phone copies with the server container they belong to, and drawn offline.
 *
 * Asked once per full pass, and after the first time only for what changed since the newest one
 * held (`updatedSince`), so a server whose emoji did not move costs one small request every fifteen
 * minutes and no write. A picture is downloaded only when its emoji is new or changed.
 */
export async function syncCustomEmoji(io: MirrorIo, source: ChatSource, serverId: string): Promise<void> {
    if (!source.listCustomEmoji || !source.fetchCustomEmoji) {
        return;
    }
    try {
        const server = await io.client.getContainer(serverId);
        const config = configOf(server);
        const known = readCustomEmojiConfig(config.customEmoji);
        const since = typeof config.customEmojiSince === "string" ? config.customEmojiSince : undefined;
        const listed = await source.listCustomEmoji(since);
        doing(`custom emoji: ${listed.update.length} listed${since ? " as changed" : ""}`);
        const next = carriedEmoji(known, since, listed.remove);
        let newest = since ?? "";
        // One that could not be fetched is asked about again next pass: the mark does not pass it.
        let failed = false;
        for (const emoji of listed.update) {
            if (emoji.updatedAt > newest) {
                newest = emoji.updatedAt;
            }
            // Renamed: the old name is the same id, and must not stay drawable.
            forgetRenamed(next, emoji);
            const unchanged = unchangedEmoji(known[emoji.name], emoji);
            if (unchanged) {
                next[emoji.name] = unchanged;
                continue;
            }
            const entry = await fetchEmoji(io, source, server, emoji);
            if (entry) {
                next[emoji.name] = entry;
            } else {
                failed = true;
            }
        }
        if (failed) {
            newest = since ?? "";
        }
        if (same(next, known) && (newest || undefined) === since) {
            return;
        }
        // Read again: the faces are written onto this same container a moment earlier in the pass.
        const fresh = await io.client.getContainer(serverId);
        await io.client.updateContainer(serverId, {
            config: {
                ...configOf(fresh),
                customEmoji: next,
                ...(newest ? { customEmojiSince: newest } : { customEmojiSince: undefined })
            }
        });
    } catch (error) {
        // A server without the endpoint, or one that refuses it, has no custom emoji to draw.
        io.logger.warn("could not read the server's custom emoji", error);
    }
}

/**
 * One custom emoji's picture, downloaded and stored as a blob on the server container — or nothing
 * when it could not be, which the pass counts as a failure to ask about again.
 */
async function fetchEmoji(
    io: MirrorIo,
    source: ChatSource,
    server: Container,
    emoji: Parameters<NonNullable<ChatSource["fetchCustomEmoji"]>>[0]
): Promise<CustomEmojiEntry | undefined> {
    try {
        const picture = await source.fetchCustomEmoji!(emoji);
        if (!picture) {
            return undefined;
        }
        const blob = await io.client.uploadBlob(server.id, picture.content, {
            contentType: picture.contentType,
            role: `emoji:${emoji.name}`,
            safety: fileSafety(server)
        });
        return {
            id: emoji.id,
            blobId: blob.id,
            ...(emoji.aliases.length > 0 ? { aliases: emoji.aliases } : {}),
            updatedAt: emoji.updatedAt
        };
    } catch (error) {
        io.logger.warn(`could not mirror the custom emoji :${emoji.name}:`, error);
        return undefined;
    }
}

/** The entry already held for an emoji, with the aliases the server lists now — when its picture has not changed. */
function unchangedEmoji(
    held: CustomEmojiEntry | undefined,
    emoji: { id: string; aliases: string[]; updatedAt: string }
): CustomEmojiEntry | undefined {
    if (held && held.id === emoji.id && held.updatedAt === emoji.updatedAt) {
        return {
            id: held.id,
            blobId: held.blobId,
            ...(emoji.aliases.length > 0 ? { aliases: emoji.aliases } : {}),
            updatedAt: held.updatedAt
        };
    }
    return undefined;
}

/**
 * The entries a custom-emoji listing starts from: none for a full listing (no `since`), and for a
 * listing of changes every `known` one whose id it does not list as removed. A new record.
 */
function carriedEmoji(
    known: Record<string, CustomEmojiEntry>,
    since: string | undefined,
    remove: string[]
): Record<string, CustomEmojiEntry> {
    const next: Record<string, CustomEmojiEntry> = since ? { ...known } : {};
    const removed = new Set(remove);
    for (const [name, entry] of Object.entries(next)) {
        if (removed.has(entry.id)) {
            delete next[name];
        }
    }
    return next;
}

/** Drops every name in `next` that is this emoji's id under another name: what a rename leaves behind. */
function forgetRenamed(next: Record<string, CustomEmojiEntry>, emoji: { id: string; name: string }): void {
    for (const [name, entry] of Object.entries(next)) {
        if (entry.id === emoji.id && name !== emoji.name) {
            delete next[name];
        }
    }
}
