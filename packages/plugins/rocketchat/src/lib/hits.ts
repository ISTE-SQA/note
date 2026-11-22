import { batchLoader } from "@note/ui/lib/batch";
import type { HitLocation, HitRowContext } from "@note/plugin-api";
import type { Container } from "@note/protocol";

/**
 * The containers behind a page of search hits, fetched together (ADR 0059).
 *
 * A hit carries a title, a path and a snippet — enough for the shell's own row and not enough for a
 * chat's: a message is a **face, a person and a time**, and all three are in the message container's
 * config rather than in the hit. One `get` per row would be twenty round trips to put one list up, so
 * `batchLoader` collects everything the list asks for in a tick and asks once.
 *
 * One loader per panel, keyed by the context the shell built for that view. Not one per plugin: two
 * panels are two lists, and a `WeakMap` on the context lets the loader and everything it remembers go
 * when the view does.
 */
const loaders = new WeakMap<HitRowContext, (id: string) => Promise<Container | undefined>>();

/** One batching loader per hit-row context, so a page of rows asks for its containers in one request. */
export function containerLoader(ctx: HitRowContext): (id: string) => Promise<Container | undefined> {
    let load = loaders.get(ctx);
    if (!load) {
        load = batchLoader<Container>((ids) => ctx.containers.many(ids));
        loaders.set(ctx, load);
    }
    return load;
}

/**
 * Where a message was said, out of the location the shell worked out for the row (ADR 0059).
 *
 * **Two levels of the mirror's tree, and not the third.** A server is mirrored as
 * `server / Channels / room` — the middle one is a section this plugin invented for the sidebar, and
 * nobody says "in Channels" about anything. So the row names the server and the room and skips what
 * is between them, which no generic breadcrumb could know to do.
 *
 * The shell's own subtractions have already happened: `location.entries` has had everything the reader
 * is standing in removed, so this is "Rocket.Chat / #backlog" in the palette and "#backlog" in the
 * server's panel. `showing` is the third one, and it is this plugin's to make — **the room open in the
 * view right now**. A chat server is one container holding every room, so the shell sees a search of
 * the whole server whether the reader is looking at `#backlog` or at nothing; only the client knows
 * which conversation is on screen beside the panel, and naming that room on every row is the same
 * mistake one level down.
 *
 * **No `#`.** The row used to type one in front of the room, and it was wrong for every direct
 * message: a DM is a `rocketchat-channel` like any other and its title is a person's name, so a list
 * of chat results read `#Nik`, `#Anna Meier`. What kind of room it is lives in the container's config,
 * and a location entry carries an id, a title and a type — deliberately, because it is drawn twenty at
 * a time. A plain breadcrumb is right in both cases; `RoomMark` is what draws the glyph where the kind
 * is actually known.
 *
 * An upstream hit (ADR 0062) has a synthetic entry for its room, which is deliberate — the row wants a
 * *name*, and where the room is not a container here that is still the true one.
 */
export function placeOfHit(location: HitLocation, showing?: string): string {
    return location.entries
        .filter((entry) => entry.type === "rocketchat-server" || entry.type === "rocketchat-channel")
        .filter((entry) => entry.id !== showing)
        .map((entry) => entry.title)
        .join(" / ");
}
