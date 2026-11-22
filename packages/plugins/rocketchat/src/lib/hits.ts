import type { HitLocation } from "@note/plugin-api";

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
