import { configOf, type Container } from "@note/protocol";
import type { ChatSource, ChatUser } from "../source.js";
import { fileSafety, same, textAt, type MirrorIo } from "./platform.js";

/**
 * The people of a RocketChat server, as containers under its `People` folder, and their faces, as blobs
 * on the server container (§7.7, §7.9) — with the index a status change finds its person by.
 *
 * A module of its own because it is the slow end of a pass, run in a line of its own
 * (`ChatMirror.meetSpeakers`), and it writes no message.
 */

/** Which person container a handle is, per server, so a status change can be written onto it. */
export class PeopleIndex {
    /** `serverId → username → person container`, and when it was read. */
    private readonly people = new Map<string, { at: number; ids: Map<string, string> }>();

    constructor(private readonly io: MirrorIo) {}

    /**
     * Somebody's status, as the server just announced it (`user-status`, ADR 0069's socket).
     *
     * Only for a person already in the people folder. The stream carries every account on the server,
     * and a company's RocketChat is thousands of people this account has never spoken to — making a
     * container for each would be mirroring a directory nobody asked for.
     */
    async applyPresence(serverId: string, username: string, status: string): Promise<void> {
        const personId = await this.personId(serverId, username);
        if (!personId) {
            return;
        }
        // Only "gone" re-reads the folder; any other failure goes to the socket's handler, which logs it.
        const person = await this.io.client.findContainer(personId);
        if (!person) {
            this.people.delete(serverId);
            return;
        }
        const config = configOf(person);
        if (config.status === status) {
            return;
        }
        await this.io.client.updateContainer(person.id, { config: { ...config, status } });
    }

    /**
     * Which container a handle is, from a listing kept for a minute.
     *
     * A miss re-reads the folder only once the listing is a minute old: on a big server almost every
     * status change is somebody who is not in it, and a listing per miss would be a request per
     * stranger per status change.
     */
    private async personId(serverId: string, username: string): Promise<string | undefined> {
        const cached = this.people.get(serverId);
        const found = cached?.ids.get(username);
        if (found || (cached && Date.now() - cached.at < 60_000)) {
            return found;
        }
        const ids = new Map<string, string>();
        for await (const child of this.io.client.iterateChildren(serverId)) {
            if (child.type !== "rocketchat-people") {
                continue;
            }
            for await (const person of this.io.client.iterateChildren(child.id)) {
                const handle = textAt(person, "username");
                if (handle) {
                    ids.set(handle, person.id);
                }
            }
        }
        this.people.set(serverId, { at: Date.now(), ids });
        return ids.get(username);
    }
}

/**
 * Profile pictures, mirrored to blobs on the server container.
 *
 * They live there, and not on each message, because a picture belongs to a person rather than to
 * a sentence: one blob per account, referenced by `config.avatars` as `username → blobId`, and
 * the browser resolves it through the platform's own origin like every other image (D4).
 *
 * Fetched once per person and not re-checked. A changed photograph therefore stays stale until
 * somebody deletes the map — which is the cheap end of a trade whose expensive end is one HTTP
 * request per participant per poll, forever, to learn that nothing has changed.
 */
export async function syncAvatars(
    io: MirrorIo,
    source: ChatSource,
    server: Container,
    speakers: Set<string>
): Promise<Record<string, string>> {
    const config = configOf(server);
    const known = (config.avatars as Record<string, string> | undefined) ?? {};
    const wanted = [...speakers].filter((username) => !known[username]);
    if (wanted.length === 0) {
        return known;
    }

    const avatars = { ...known };
    for (const username of wanted) {
        try {
            const picture = await source.fetchAvatar(username);
            if (!picture) {
                continue;
            }
            const blob = await io.client.uploadBlob(server.id, picture.content, {
                contentType: picture.contentType,
                role: `avatar:${username}`,
                safety: fileSafety(server)
            });
            avatars[username] = blob.id;
        } catch (error) {
            // A face is a nicety; the initials the browser draws instead are not a failure worth
            // stopping a mirror pass for.
            io.logger.warn(`could not mirror ${username}'s avatar`, error);
        }
    }

    if (!same(avatars, known)) {
        // Written only when it changed. This is a container the service also *listens* to, and a
        // pass that writes on every run is a mirror that triggers itself forever — the loop the
        // wiki mirror was caught in.
        await io.client.updateContainer(server.id, { config: { ...config, avatars } });
    }
    return avatars;
}

/**
 * The people, as containers (§7.7).
 *
 * A chat is made of rooms *and* of the people in them, and until now only the rooms were things:
 * a person existed as a username on a message and nowhere else, so there was nothing to open,
 * nothing to search, nothing to link a calendar invitation at. One container per person, under a
 * `People` folder on the server, fixes all four at once — and gives the platform its contacts
 * (§7.9), because a chat user carries an address as well as a handle.
 *
 * Only people this account has actually **seen**. `users.list` would be everybody on the server,
 * which is an admin permission this account may not have and a directory nobody asked to mirror.
 *
 * The status is the one field here that changes by the minute, and it is why the write is guarded
 * by `same()` rather than by "is it new": a pass that wrote every user on every poll would be a
 * mirror triggering itself forever, which is the trap `syncAvatars` above is already shaped
 * around.
 */
export async function syncPeople(
    io: MirrorIo,
    source: ChatSource,
    server: Container,
    speakers: Set<string>,
    avatars: Record<string, string>,
    self: string,
    options: { onlyNew?: boolean } = {}
): Promise<void> {
    const wanted = new Set(speakers);
    if (self) {
        wanted.add(self);
    }
    if (wanted.size === 0 && options.onlyNew) {
        return;
    }

    const people = await peopleFolder(io, server.id);
    let folder = people.folder;
    const existing = people.existing;

    // `users.info` is one request per person, so a caller that runs on every incoming message
    // asks only about the ones it has never seen; a scheduled pass asks about everybody, which is
    // what keeps a status from going stale.
    // "New" includes somebody whose face has only just been fetched: a person made before their
    // avatar was known would otherwise carry no picture until a full pass rewrote them.
    // A full pass also asks about everybody already in the folder. It used to reach them through
    // every message of every room, which is a listing no read makes any more (`storedMessages`).
    const asking = whoToAsk(wanted, existing, avatars, options.onlyNew);
    if (asking.length === 0) {
        return;
    }

    let users: ChatUser[];
    try {
        users = await source.fetchUsers(asking);
    } catch (error) {
        // A server that will not answer about its people is still a server whose rooms mirrored.
        io.logger.warn("could not read the people on this server", error);
        return;
    }
    if (users.length === 0) {
        return;
    }

    folder ??= await io.client.createContainer({
        type: "rocketchat-people",
        parentId: server.id,
        title: "People",
        icon: "users",
        config: {}
    });

    for (const user of users) {
        const config = personConfig(user, avatars, server.id, self);
        await writePerson(io, folder.id, user, existing.get(user.username), config);
    }
}

/**
 * One user's row in the people folder: created when there is none (`person`), rewritten when its
 * title or config differs from what the server says now, and left alone otherwise.
 */
async function writePerson(
    io: MirrorIo,
    folderId: string,
    user: ChatUser,
    person: Container | undefined,
    config: Record<string, unknown>
): Promise<void> {
    const title = user.name || user.username;
    if (!person) {
        await io.client.createContainer({
            type: "rocketchat-user",
            parentId: folderId,
            title,
            icon: "user",
            config
        });
        return;
    }
    if (same(configOf(person), config) && person.title === title) {
        return;
    }
    await io.client.updateContainer(person.id, { title, config });
}

/** The server's people folder, if it has one, and the people in it by username. */
async function peopleFolder(
    io: MirrorIo,
    serverId: string
): Promise<{ folder?: Container; existing: Map<string, Container> }> {
    let folder: Container | undefined;
    const existing = new Map<string, Container>();
    for await (const child of io.client.iterateChildren(serverId)) {
        if (child.type !== "rocketchat-people") {
            continue;
        }
        folder = child;
        for await (const person of io.client.iterateChildren(child.id)) {
            const username = textAt(person, "username");
            if (username) {
                existing.set(username, person);
            }
        }
    }
    return { folder, existing };
}

/**
 * Whom a people pass asks about: everybody wanted and, on a full pass, everybody already in the
 * folder — or, with `onlyNew`, only those not mirrored yet or whose face has changed.
 */
function whoToAsk(
    wanted: Set<string>,
    existing: Map<string, Container>,
    avatars: Record<string, string>,
    onlyNew: boolean | undefined
): string[] {
    if (!onlyNew) {
        for (const username of existing.keys()) {
            wanted.add(username);
        }
    }
    return onlyNew
        ? [...wanted].filter((username) => {
              const person = existing.get(username);
              return (
                  !person || (avatars[username] !== undefined && textAt(person, "avatarBlobId") !== avatars[username])
              );
          })
        : [...wanted];
}

/** A person container's config, from what the server says about them and the face fetched for them. */
function personConfig(
    user: ChatUser,
    avatars: Record<string, string>,
    serverId: string,
    self: string
): Record<string, unknown> {
    return {
        username: user.username,
        userId: user.id,
        name: user.name,
        status: user.status,
        statusText: user.statusText,
        email: user.email,
        roles: user.roles,
        // The face is a blob on the *server* container, so the browser is told both halves:
        // which blob, and which container to reach it through (D4).
        ...(avatars[user.username] ? { avatarBlobId: avatars[user.username], avatarIn: serverId } : {}),
        self: user.username === self
    };
}
