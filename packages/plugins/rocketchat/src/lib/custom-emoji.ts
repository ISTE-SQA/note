import type { ContainerContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";
import { computed, inject, provide, type ComputedRef, type InjectionKey, type Ref } from "vue";

/**
 * A chat server's **custom emoji** — the ones an administrator uploaded — as this plugin draws them.
 *
 * RocketChat writes one exactly like a standard emoji, `:partyparrot:`, in a message's text and as a
 * reaction's key, and draws it from `/emoji-custom/partyparrot.gif` on its own host. The browser here
 * may not ask another host for a picture (`img-src 'self'`, D4), so the mirror keeps each one as a blob
 * on the **server container** (`service/mirror/server-facts.ts`, `syncCustomEmoji`), the way it keeps faces, and
 * lists them in the server's config. Everything below reads that list: it arrives with the server
 * container every view already holds, it is in the desktop's and the phone's copy with it, and so a
 * room drawn offline draws its emoji too.
 *
 * A name nobody uploaded stays the text it was, exactly as an unknown standard shortcode does.
 */

export interface CustomEmoji {
    /** `partyparrot` — between the colons, without them. */
    name: string;
    /** Other names that draw the same picture. RocketChat accepts them in messages and reactions. */
    aliases: string[];
    /** The mirrored picture, on the server container. */
    blobId: string;
}

/** The custom emoji off a server container's config, sorted by name. Empty for a server with none. */
export function readCustomEmoji(server: Container | undefined): CustomEmoji[] {
    const raw = (server?.config as Record<string, unknown> | null | undefined)?.customEmoji;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return [];
    }
    const found: CustomEmoji[] = [];
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        const entry = (value ?? {}) as { blobId?: unknown; aliases?: unknown };
        if (!name || typeof entry.blobId !== "string" || !entry.blobId) {
            continue;
        }
        const aliases = Array.isArray(entry.aliases)
            ? entry.aliases.filter((alias): alias is string => typeof alias === "string" && alias.length > 0)
            : [];
        found.push({ name, aliases, blobId: entry.blobId });
    }
    return found.sort((left, right) => left.name.localeCompare(right.name));
}

/** `:name:` or `name` → the bare name. */
function bare(shortcode: string): string {
    return shortcode.trim().replace(/^:|:$/g, "");
}

/** Every name and alias → its emoji. A name wins over somebody else's alias that happens to equal it. */
export function indexCustomEmoji(list: readonly CustomEmoji[]): Map<string, CustomEmoji> {
    const index = new Map<string, CustomEmoji>();
    for (const emoji of list) {
        index.set(emoji.name, emoji);
    }
    for (const emoji of list) {
        for (const alias of emoji.aliases) {
            if (!index.has(alias)) {
                index.set(alias, emoji);
            }
        }
    }
    return index;
}

/**
 * The custom emoji matching what somebody typed into a picker or after a colon, best first: the name
 * itself, a name starting with it, an alias starting with it, then a name or alias containing it.
 */
export function searchCustomEmoji(list: readonly CustomEmoji[], query: string): CustomEmoji[] {
    const needle = bare(query).toLowerCase();
    if (!needle) {
        return [...list];
    }
    const ranked: { emoji: CustomEmoji; band: number }[] = [];
    for (const emoji of list) {
        const name = emoji.name.toLowerCase();
        const aliases = emoji.aliases.map((alias) => alias.toLowerCase());
        const band =
            name === needle
                ? 0
                : name.startsWith(needle)
                  ? 1
                  : aliases.some((alias) => alias.startsWith(needle))
                    ? 2
                    : name.includes(needle) || aliases.some((alias) => alias.includes(needle))
                      ? 3
                      : undefined;
        if (band !== undefined) {
            ranked.push({ emoji, band });
        }
    }
    return ranked
        .sort((a, b) => a.band - b.band || a.emoji.name.localeCompare(b.emoji.name))
        .map((entry) => entry.emoji);
}

/** What a view hands down to everything that draws an emoji: the list, and a picture for a shortcode. */
export interface CustomEmojiSet {
    list: CustomEmoji[];
    /** The picture's URL for `:name:` (or an alias), or undefined when this server has no such emoji. */
    url(shortcode: string): string | undefined;
    /** The canonical `:name:` for a shortcode, so a reaction by alias reads as the same reaction. */
    canonical(shortcode: string): string | undefined;
}

const EMPTY: CustomEmojiSet = { list: [], url: () => undefined, canonical: () => undefined };

/** The set for one server's list, with its pictures addressed through that server container. */
export function customEmojiSet(list: CustomEmoji[], contentUrl: (blobId: string) => string): CustomEmojiSet {
    if (list.length === 0) {
        return EMPTY;
    }
    const index = indexCustomEmoji(list);
    const urls = new Map<string, string>();
    return {
        list,
        url(shortcode) {
            const emoji = index.get(bare(shortcode));
            if (!emoji) {
                return undefined;
            }
            let url = urls.get(emoji.blobId);
            if (!url) {
                url = contentUrl(emoji.blobId);
                urls.set(emoji.blobId, url);
            }
            return url;
        },
        canonical(shortcode) {
            const emoji = index.get(bare(shortcode));
            return emoji ? `:${emoji.name}:` : undefined;
        }
    };
}

const KEY: InjectionKey<ComputedRef<CustomEmojiSet>> = Symbol("rocketchat-custom-emoji");

/**
 * Called by a view that holds the server container — the conversation, the single message — so every
 * row, reaction, picker and composer under it draws that server's emoji without each being handed
 * them through four levels of props.
 */
export function provideCustomEmoji(
    ctx: ContainerContext,
    server: Ref<Container | undefined>
): ComputedRef<CustomEmojiSet> {
    const set = computed(() => {
        const current = server.value;
        return current
            ? customEmojiSet(readCustomEmoji(current), (blobId) => ctx.blobs.contentUrl(blobId, current.id))
            : EMPTY;
    });
    provide(KEY, set);
    return set;
}

/** The server's custom emoji, from the nearest view that provided them; none outside one. */
export function useCustomEmoji(): ComputedRef<CustomEmojiSet> {
    return inject(
        KEY,
        computed(() => EMPTY)
    );
}
