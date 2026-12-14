/**
 * RocketChat's REST API, as much of it as a mirror needs.
 *
 * The endpoints are the ones the official clients use — `login`, `subscriptions.get`, the three
 * `*.history` calls, `chat.syncMessages`, `chat.sendMessage`, `rooms.upload` — with the same auth
 * headers, because a server administrator who sees this traffic should recognise it as a client
 * rather than as something scraping them.
 *
 * **Realtime lives next door, in `ddp.ts`** (ADR 0069). This class is the half that asks questions;
 * the socket is the half that is told when to ask one. The two share a session — {@link session} —
 * so the account signs in once however new a message arrives.
 */
import type {
    ChatAttachment,
    ChatCustomEmoji,
    ChatHistory,
    ChatInteraction,
    ChatMessage,
    ChatRoom,
    ChatSource,
    ChatUser,
    ChatAccountSettings,
    NewChannel,
    NewDiscussion
} from "./source.js";
import { assertAllowedHost, safePublicFetch } from "@note/plugin-sdk-server";
import type { UiAnswer } from "../src/lib/uikit.js";
import type { ChatCommand } from "../src/lib/commands.js";
import { SurfaceListener } from "./surfaces.js";
import { PICTURE_MAX_BYTES, pictureName, smallerRendition, sniffImage } from "../src/lib/pictures.js";
import {
    mediaTypes,
    previewFields,
    readCustomEmoji,
    readStatus,
    toMessage,
    type RawCustomEmoji,
    type RawMessage,
    type RawRoom,
    type RawSubscription,
    type RawUser
} from "./rocketchat/wire.js";
import { allowedHosts, readCapped, RocketChatRefusal, RocketChatRest, type Session } from "./rocketchat/rest.js";
import {
    listCommands,
    runSlashCommand,
    sendInteraction,
    sendViewAction,
    sendViewSubmit,
    type CommandRequest,
    type ViewActionRequest,
    type ViewSubmitRequest
} from "./rocketchat/apps.js";

/** Kept here for the realtime half, which reads a frame with the same reader as a REST answer. */

/**
 * The most of one `chat.syncMessages` answer that is read (see `fetchSincePaged`). A normal pass's
 * answer is a few kilobytes; eight megabytes is thousands of messages, and decoded and parsed it is a
 * small part of the heap.
 */
const SYNC_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Rooms being caught up a page at a time, by server address and room, until a page comes back short.
 * Kept across sources (one is made per pass), so a room found too far behind is not asked for its
 * whole answer again on every pass in between.
 */
const pagingRooms = new Set<string>();

/** A custom emoji is a few kilobytes; one past this is not something to draw at the size of a letter. */
const CUSTOM_EMOJI_MAX_BYTES = 2 * 1024 * 1024;

/**
 * One RocketChat account over its REST API: rooms, history, people, search and the sends, under a
 * session shared by every source for the same account.
 */
export class RocketChatSource implements ChatSource {
    /**
     * Where a failure that is not worth failing over goes — one room in a search refusing, so far.
     * Set by the service, which owns the logger; unset in a test, where nothing is listening.
     */
    log: ((message: string, error?: unknown) => void) | undefined;
    /** The authenticated door every call goes through, and the session it shares (`rocketchat/rest.ts`). */
    private readonly rest: RocketChatRest;

    constructor(private readonly settings: ChatAccountSettings) {
        this.rest = new RocketChatRest(settings);
    }

    /**
     * The rooms this account is in — channels, private groups, discussions and direct messages alike.
     *
     * From **subscriptions** rather than from the three room listings, because a subscription is what
     * RocketChat's own sidebar is drawn from and it is the only place four of these live: `fname` (a
     * direct message has no name of its own, and a discussion's `name` is a random slug), `prid`,
     * whether the conversation is still open, and how much of it is unread.
     */
    async listRooms(): Promise<ChatRoom[]> {
        const [subscriptions, rooms] = await Promise.all([
            this.rest.call<{ update?: RawSubscription[] }>("subscriptions.get"),
            // Topics, the last message and who is in a direct message. A failure here costs a subtitle,
            // an order and some faces, so it is not worth failing the pass for.
            this.rest.call<{ update?: RawRoom[] }>("rooms.get").catch(() => ({}) as { update?: RawRoom[] })
        ]);
        const byId = new Map((rooms.update ?? []).map((room) => [room._id, room]));

        return (
            (subscriptions.update ?? [])
                // A conversation the user has closed is not on their sidebar, and mirroring it would put
                // it back — in the tree, where they cannot close it again.
                .filter((subscription) => subscription.open !== false)
                .map((subscription) => {
                    const room = byId.get(subscription.rid);
                    return {
                        id: subscription.rid,
                        name: subscription.fname || subscription.name || subscription.rid,
                        kind: subscription.t ?? "c",
                        parentRoomId: subscription.prid,
                        topic: room?.topic ?? "",
                        unread: typeof subscription.unread === "number" ? subscription.unread : 0,
                        // The room's `lm` first: a subscription carries one only sometimes. Then when this
                        // account joined, for a room nobody has spoken in — reading that as "never" would
                        // sort it below rooms that are deader. Not the subscription's `_updatedAt`, which
                        // moves every time the room is *read* and would reorder the rail on a click.
                        lastAt: room?.lm ?? subscription.lm ?? subscription.ts ?? subscription._updatedAt,
                        // One line of what was last said, for a row that has two (`previewOf`). A
                        // system message — somebody joined, the topic changed — is given its own
                        // wording rather than the empty string its `msg` usually is, because a row
                        // with a blank second line reads as a room whose preview failed to load.
                        ...previewFields(room?.lastMessage),
                        // The room's own, never the subscription's: `subscription.ts` is the day this
                        // account joined, which is a fact about the account and not about the room.
                        createdAt: room?.ts,
                        ...(subscription.t === "d" && room?.usernames?.length ? { members: room.usernames } : {}),
                        // A group conversation's `name` is every handle in it run together, so only a
                        // conversation of two (or one, with yourself) has a peer to name.
                        ...(subscription.t === "d" && subscription.name && [1, 2].includes(room?.usernames?.length ?? 0)
                            ? { peer: subscription.name }
                            : {}),
                        ...(typeof room?.usersCount === "number" ? { memberCount: room.usersCount } : {})
                    };
                })
        );
    }

    /**
     * A room's history, in the only two shapes that are bounded.
     *
     * **The first pass** reads the newest `limit` through the room kind's own `history` endpoint, and
     * stops there: a mirror never has a sync-all path, and that is not a preference, because a company's RocketChat
     * has years in it. Anything above that window is reached one page at a time by {@link fetchBefore},
     * when a reader scrolls up to it and not before.
     *
     * **Every pass after that** reads `chat.syncMessages`, which answers by `_updatedAt` rather than
     * by `ts`. That difference is the reason it is here: an edit, a reaction and a reply all leave the
     * message's `ts` where it was, so a mirror that pages by `ts` — as this one used to — sees a
     * conversation's first hour and never notices anything that happens to it afterwards.
     */
    async fetchSince(room: ChatRoom, limit: number, since: string | undefined): Promise<ChatHistory> {
        if (!since) {
            return this.fetchWindow(room, limit, undefined);
        }
        const paging = `${this.settings.url}|${room.id}`;
        if (!pagingRooms.has(paging)) {
            const query = new URLSearchParams({ roomId: room.id, lastUpdate: since });
            const result = await this.rest.callCapped<{ result?: { updated?: RawMessage[]; deleted?: RawMessage[] } }>(
                `chat.syncMessages?${query}`,
                SYNC_MAX_BYTES
            );
            if (result !== "too-big") {
                return this.toHistory(result.result?.updated ?? [], result.result?.deleted ?? [], since);
            }
            pagingRooms.add(paging);
            this.log?.(
                `${room.name} is too far behind to be told in one answer; catching up ${limit} changes at a time`
            );
        }
        const history = await this.fetchSincePaged(room, limit, since);
        if (!history.more) {
            pagingRooms.delete(paging);
        }
        return history;
    }

    /**
     * **A room too far behind to be told in one answer** (2026-10-24), a page at a time.
     *
     * `chat.syncMessages?lastUpdate=` has no count: it answers every message whose `_updatedAt` moved
     * since the mark, each with RocketChat's parsed-markdown tree and link previews. A room whose mark
     * is old, or one somebody in it was renamed in (RocketChat then rewrites every message they ever
     * sent), is one answer of hundreds of megabytes. On cluster6 that answer killed the service: V8
     * gave up turning it into a string (`DecodeUTF8`, `Reached heap limit` at 382 MB).
     *
     * The cursor form (RocketChat 6.x and later) walks `_updatedAt` upwards, `limit` at a time, with
     * deletions as a separate walk of `_deletedAt`. The mark comes back as far as **both** walks got, so
     * nothing between the old mark and the new one is skipped, and `more` says to ask again.
     *
     * One trap in it: the next page starts **after** a millisecond (`$gt`), so messages sharing the
     * last one's `_updatedAt` that did not fit would be passed over, and a rename stamps many messages
     * with one millisecond. So the mark is put a millisecond before the last one, and that group is asked
     * for again (writing a message twice changes nothing). Only a page that is *all* one millisecond
     * cannot be got past that way. Then the rest of that group is skipped, and a warning says so.
     */
    private async fetchSincePaged(room: ChatRoom, limit: number, since: string): Promise<ChatHistory> {
        const from = Date.parse(since);
        const page = async (type: "UPDATED" | "DELETED"): Promise<RawMessage[]> => {
            const query = new URLSearchParams({ roomId: room.id, type, next: String(from), count: String(limit) });
            const answer = await this.rest.callCapped<{ result?: { updated?: RawMessage[]; deleted?: RawMessage[] } }>(
                `chat.syncMessages?${query}`,
                SYNC_MAX_BYTES
            );
            if (answer === "too-big") {
                throw new Error(`a page of ${limit} changes in ${room.name} is over ${SYNC_MAX_BYTES} bytes`);
            }
            return (type === "UPDATED" ? answer.result?.updated : answer.result?.deleted) ?? [];
        };
        const updated = await page("UPDATED");
        const deleted = await page("DELETED");
        const history = this.toHistory(updated, deleted, since);
        const stamps = (raws: RawMessage[], key: "_updatedAt" | "_deletedAt"): number[] =>
            raws.map((raw) => Date.parse(String(raw[key] ?? ""))).filter((ms) => Number.isFinite(ms));
        // Where each walk would have to go on from, if it is not done.
        let until = Infinity;
        for (const [raws, key] of [
            [updated, "_updatedAt"],
            [deleted, "_deletedAt"]
        ] as const) {
            const times = stamps(raws, key);
            if (raws.length < limit || times.length === 0) {
                continue;
            }
            const first = Math.min(...times);
            const last = Math.max(...times);
            if (first === last) {
                this.log?.(`${raws.length}+ changes in ${room.name} share one millisecond; any past those are skipped`);
                until = Math.min(until, last);
            } else {
                until = Math.min(until, last - 1);
            }
        }
        if (until === Infinity) {
            return history;
        }
        return { ...history, mark: new Date(Math.max(until, from)).toISOString(), more: true };
    }

    /**
     * One page of a room's past, ending just before `before` — or the newest page when there is no
     * `before` yet.
     *
     * `showThreadMessages`, or a page arrives with every threaded reply missing: RocketChat's history
     * endpoints leave them out by default, which is right for a client that draws threads in a panel
     * of their own and wrong for a mirror that stores them as containers.
     */
    async fetchBefore(room: ChatRoom, limit: number, before: string): Promise<ChatHistory> {
        return this.fetchWindow(room, limit, before);
    }

    private async fetchWindow(room: ChatRoom, limit: number, before: string | undefined): Promise<ChatHistory> {
        const query = new URLSearchParams({
            roomId: room.id,
            count: String(limit),
            showThreadMessages: "true",
            // `latest` is exclusive with `inclusive=false`, so a page cannot repeat the message the
            // previous one ended on — and cannot stall on a room where two messages share a second.
            ...(before ? { latest: before, inclusive: "false" } : {})
        });
        const result = await this.rest.call<{ messages?: RawMessage[] }>(`${historyPath(room.kind)}?${query}`);
        return this.toHistory(result.messages ?? [], [], undefined);
    }

    private toHistory(updated: RawMessage[], deleted: RawMessage[], since: string | undefined): ChatHistory {
        const messages = updated.map((raw) => toMessage(raw));
        // RocketChat answers newest first; a conversation reads the other way.
        messages.sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
        let mark = since ?? "";
        for (const message of [...messages, ...deleted.map((raw) => toMessage(raw))]) {
            mark = message.updatedAt > mark ? message.updatedAt : mark;
        }
        return { messages, deletedIds: deleted.map((raw) => raw._id), mark };
    }

    /**
     * What the server finds in one room (ADR 0062).
     *
     * `chat.search` is RocketChat's own search — the one behind the magnifying glass in their client —
     * so it already understands the operators people type there (`from:anna`, `before:2024-01-01`),
     * and the text goes through untouched rather than being interpreted here.
     *
     * A room this account may no longer read answers 403, and a server with search turned off answers
     * something else again. Both mean "nothing from this room", which is why the caller gets an empty
     * list rather than a failure: several rooms are asked in one search, and one of them saying no
     * must not lose the answers from the others.
     */
    async searchMessages(room: ChatRoom, text: string, limit: number): Promise<ChatMessage[]> {
        const query = new URLSearchParams({ roomId: room.id, searchText: text, count: String(limit) });
        const result = await this.rest
            .call<{ messages?: RawMessage[] }>(`chat.search?${query}`)
            .catch((error: unknown) => {
                this.log?.(`could not search ${room.name}`, error);
                return {} as { messages?: RawMessage[] };
            });
        return (result.messages ?? []).map((raw) => toMessage(raw));
    }

    /**
     * One message by id, or undefined where the server no longer has it — or will not show it to
     * this account, which `chat.getMessage` answers with the same 400. Anything else (a 5xx, a 429,
     * no answer) throws: the callers act on "not there" — a quote retitled as gone for good, a send
     * thought not to have happened and made again — and an outage is neither.
     *
     * With `roomId`, also undefined for a message in any other room: `rid` is checked here because
     * {@link toMessage} drops it, and a caller filing the message under a room must not be handed one
     * from elsewhere (H3).
     */
    async fetchMessage(messageId: string, roomId?: string): Promise<ChatMessage | undefined> {
        const query = new URLSearchParams({ msgId: messageId });
        const result = await this.rest
            .call<{ message?: RawMessage }>(`chat.getMessage?${query}`)
            .catch((error: unknown) => {
                if (error instanceof RocketChatRefusal && error.status === 400) {
                    return undefined;
                }
                throw error;
            });
        if (!result?.message || (roomId !== undefined && result.message.rid !== roomId)) {
            return undefined;
        }
        return toMessage(result.message);
    }

    /**
     * An uploaded file's bytes, from the same authenticated route the web client uses.
     *
     * Undefined rather than an error when the server will not give it: RocketChat's retention deletes
     * files, which is the reason they are kept here — a file that has already gone is expected,
     * not exceptional, and a mirror that threw on one would stop mirroring the messages after it.
     */
    async fetchFile(file: { id: string; name: string; contentType: string }): Promise<ChatAttachment | undefined> {
        const response = await this.rest.request(
            `file-upload/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`,
            {},
            60_000
        );
        if (!response.ok) {
            return undefined;
        }
        return {
            filename: file.name,
            contentType: response.headers.get("content-type") ?? file.contentType,
            content: new Uint8Array(await response.arrayBuffer())
        };
    }

    /**
     * Somebody's profile picture.
     *
     * `/avatar/<username>` is what RocketChat's own client points its `<img>` at, and it always
     * answers: an uploaded photograph if there is one, and otherwise the initials-on-a-colour SVG the
     * server draws itself. Both are worth mirroring — the second is what that person looks like in
     * every other client, so drawing our own instead would make the same conversation show two
     * different people.
     */
    async fetchAvatar(username: string): Promise<ChatAttachment | undefined> {
        const response = await this.rest.request(`avatar/${encodeURIComponent(username)}`, {}, 15_000);
        if (!response.ok) {
            return undefined;
        }
        const contentType = response.headers.get("content-type") ?? "image/png";
        const extension = contentType.includes("svg") ? "svg" : contentType.includes("png") ? "png" : "jpg";
        return {
            filename: `${username}.${extension}`,
            contentType,
            content: new Uint8Array(await response.arrayBuffer())
        };
    }

    /**
     * A picture a message shows from a URL (`ChatSource.fetchPicture`).
     *
     * Two doors, by where the address points (ADR 0034). A path on the chat server — an app's public
     * asset — is this server's own answer and goes with the session, like an upload. Anything else came
     * from content, so it is `safePublicFetch`: public addresses only, re-checked on every redirect,
     * with no cookie, no referrer and no user agent of the reader's — the picture's host learns that
     * this instance fetched it once, and nothing about who reads the room.
     *
     * Bounded at {@link PICTURE_MAX_BYTES}; a Giphy original over it is fetched again as Giphy's
     * smaller rendition. The type is read from the bytes (`sniffImage`), so an error page answered
     * with `200` is not stored as a picture.
     */
    async fetchPicture(url: string): Promise<ChatAttachment | undefined> {
        const first = await this.fetchPictureOnce(url);
        if (first !== "too-big") {
            return first;
        }
        const smaller = smallerRendition(url);
        const second = smaller ? await this.fetchPictureOnce(smaller) : undefined;
        return second === "too-big" ? undefined : second;
    }

    private async fetchPictureOnce(url: string): Promise<ChatAttachment | "too-big" | undefined> {
        const server = new URL(this.settings.url);
        const target = new URL(url, `${this.settings.url}/`);
        let response: Response;
        if (target.origin === server.origin) {
            const prefix = server.pathname.replace(/\/+$/, "");
            const path = target.pathname.startsWith(`${prefix}/`) ? target.pathname.slice(prefix.length + 1) : "";
            if (!path) {
                return undefined;
            }
            response = await this.rest.request(`${path}${target.search}`, { headers: { accept: "image/*" } }, 30_000);
        } else {
            if (!/^https?:$/.test(target.protocol)) {
                return undefined;
            }
            response = await safePublicFetch(target.toString(), {
                headers: { accept: "image/*" },
                referrer: "",
                credentials: "omit",
                signal: AbortSignal.timeout(30_000)
            });
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined); // best-effort: a body nobody reads
            return undefined;
        }
        const content = await readCapped(response, PICTURE_MAX_BYTES);
        if (content === "too-big") {
            return content;
        }
        const sniffed = sniffImage(content);
        if (!sniffed) {
            return undefined;
        }
        return {
            filename: pictureName(target.pathname, sniffed.contentType),
            contentType: sniffed.contentType,
            content
        };
    }

    /**
     * The server's custom emoji (`emoji-custom.list`). With `since`, only what changed after it, and
     * the ids of the ones deleted — RocketChat answers that from its trash, which is the only way to
     * hear about a deletion without reading the whole list again.
     */
    async listCustomEmoji(since?: string): Promise<{ update: ChatCustomEmoji[]; remove: string[] }> {
        const query = since ? `?${new URLSearchParams({ updatedSince: since })}` : "";
        const answer = await this.rest.call<{
            emojis?: { update?: RawCustomEmoji[]; remove?: { _id?: unknown }[] };
        }>(`emoji-custom.list${query}`);
        return {
            update: (answer.emojis?.update ?? []).flatMap((raw) => {
                const emoji = readCustomEmoji(raw);
                return emoji ? [emoji] : [];
            }),
            remove: (answer.emojis?.remove ?? []).flatMap((raw) => (typeof raw._id === "string" ? [raw._id] : []))
        };
    }

    /**
     * One custom emoji's picture, from the address RocketChat's own client draws it from. That route
     * needs no session, but it is the configured server, so it goes through the same door as
     * everything else asked of it. Typed from the bytes: RocketChat labels every one `image/jpeg`.
     */
    async fetchCustomEmoji(emoji: ChatCustomEmoji): Promise<ChatAttachment | undefined> {
        const response = await this.rest.request(
            `emoji-custom/${encodeURIComponent(emoji.name)}.${encodeURIComponent(emoji.extension)}`,
            {},
            30_000
        );
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined); // best-effort: a body nobody reads
            return undefined;
        }
        const content = await readCapped(response, CUSTOM_EMOJI_MAX_BYTES);
        const sniffed = content === "too-big" ? undefined : sniffImage(content);
        if (content === "too-big" || !sniffed) {
            return undefined;
        }
        return { filename: `${emoji.name}.${emoji.extension}`, contentType: sniffed.contentType, content };
    }

    /**
     * The people behind a list of handles, one `users.info` each.
     *
     * Sequential rather than in parallel: this runs on every mirror pass, the list is everybody the
     * account has seen speak, and a chat server is somebody else's machine — twenty concurrent
     * lookups on every poll is a client that gets itself rate-limited. A handle the server refuses
     * to answer for is skipped; a deactivated account is not a reason to fail a sync.
     */
    async fetchUsers(usernames: string[]): Promise<ChatUser[]> {
        const users: ChatUser[] = [];
        for (const username of usernames) {
            try {
                const answer = await this.rest.call<{ user?: RawUser }>(
                    `users.info?username=${encodeURIComponent(username)}`
                );
                const user = answer.user;
                if (user?.username) {
                    users.push({
                        id: user._id,
                        username: user.username,
                        name: user.name ?? "",
                        status: readStatus(user.status),
                        statusText: user.statusText ?? "",
                        email: user.emails?.find((entry) => entry.address)?.address ?? "",
                        roles: user.roles ?? []
                    });
                }
            } catch {
                // Not visible to this account, or gone. Both are "no such person, as far as we are
                // concerned", which is what an absent entry means to the mirror.
            }
        }
        return users;
    }

    /** The direct room with somebody, created on the first call and found on every one after it. */
    async openDirect(username: string): Promise<string> {
        const answer = await this.rest.call<{ room?: { _id?: string; rid?: string } }>("im.create", {
            method: "POST",
            body: JSON.stringify({ username })
        });
        const roomId = answer.room?.rid ?? answer.room?._id;
        if (!roomId) {
            throw new Error("RocketChat did not say which room the conversation is in");
        }
        return roomId;
    }

    /**
     * Makes a channel or a private group.
     *
     * Two endpoints for one gesture, which is RocketChat's shape and not ours: `channels.create` is
     * public and `groups.create` is private, and they take and answer the same thing. The only thing
     * neither takes is a **topic**, so that is a second call — best effort, because a room that
     * exists without its subtitle is a room that exists, and reporting a failure here would make the
     * person try again and hit "name already taken".
     *
     * The account making the room is in it whatever `members` says; RocketChat adds the creator.
     */
    async createChannel(request: NewChannel): Promise<string> {
        const kind = request.private ? "groups" : "channels";
        const answer = await this.rest.call<{ channel?: { _id?: string }; group?: { _id?: string } }>(
            `${kind}.create`,
            {
                method: "POST",
                body: JSON.stringify({
                    name: request.name,
                    ...(request.members?.length ? { members: request.members } : {})
                })
            }
        );
        const roomId = answer.channel?._id ?? answer.group?._id;
        if (!roomId) {
            throw new Error("RocketChat did not say which room it made");
        }
        if (request.topic) {
            await this.rest
                .call(`${kind}.setTopic`, {
                    method: "POST",
                    body: JSON.stringify({ roomId, topic: request.topic })
                })
                .catch((error: unknown) => {
                    // The room is made, and a room without its topic is still the room that was asked for.
                    this.log?.(`could not set the topic of ${request.name}`, error);
                    return undefined;
                });
        }
        return roomId;
    }

    /**
     * Starts a discussion under a room.
     *
     * `rooms.createDiscussion` is the one endpoint for it — a discussion made by hand as a channel
     * with a `prid` bolted on afterwards is not the same thing, and the parent channel does not get
     * the notice that says where the tangent went.
     *
     * `t_name` is the display name, spelled that way because a discussion's `name` is the slug
     * RocketChat generates for the URL. `reply` is the opening message and `pmid` the message it was
     * started from; both are omitted rather than sent empty, since an empty `pmid` is a 400.
     *
     * **Privacy is not ours to choose.** A discussion inherits it from the room it hangs off, which is
     * RocketChat's rule and the right one — a private group's tangent must not be a public channel —
     * so there is nothing here to offer and nothing to get wrong.
     */
    async createDiscussion(request: NewDiscussion): Promise<string> {
        const answer = await this.rest.call<{ discussion?: { _id?: string; rid?: string } }>("rooms.createDiscussion", {
            method: "POST",
            body: JSON.stringify({
                prid: request.parentRoomId,
                t_name: request.name,
                ...(request.parentMessageId ? { pmid: request.parentMessageId } : {}),
                ...(request.message ? { reply: request.message } : {}),
                ...(request.members?.length ? { users: request.members } : {})
            })
        });
        const roomId = answer.discussion?._id ?? answer.discussion?.rid;
        if (!roomId) {
            throw new Error("RocketChat did not say which room the discussion is in");
        }
        return roomId;
    }

    /**
     * Posts a message. `chat.sendMessage` rather than `chat.postMessage`, because only the former
     * carries `tmid` — replying inside a thread is otherwise a new line in the channel — and `_id`:
     * a message posted under an id of the caller's choosing is one a second attempt can look for
     * before it posts again (`courier.ts`). RocketChat refuses a second message under the same id.
     */
    async send(
        roomId: string,
        markdown: string,
        options: { threadId?: string; id?: string } = {}
    ): Promise<string | undefined> {
        const answer = await this.rest.call<{ message?: { _id?: string } }>("chat.sendMessage", {
            method: "POST",
            body: JSON.stringify({
                message: {
                    ...(options.id ? { _id: options.id } : {}),
                    rid: roomId,
                    msg: markdown,
                    ...(options.threadId ? { tmid: options.threadId } : {})
                }
            })
        });
        // The upstream id of what was just posted, so the caller can find the container the mirror
        // makes for it. Optional because a server that stops returning it is not a failed send.
        return answer.message?._id;
    }

    /**
     * Uploads a file and posts the message that carries it.
     *
     * **Two calls, because RocketChat 8.0.0 removed the one.** `rooms.upload/:rid` did the whole thing
     * in a single multipart POST and was deprecated in 7.x in favour of `rooms.media/:rid`; 8.0.0
     * deleted the route, so the request fell through to the API router's catch-all and the only sign
     * of it was a bare `404` — no error body, no `errorType`, nothing to distinguish "this endpoint is
     * gone" from "this room is". Reads and writes went on working the whole time, which is what made
     * it look like a permission problem rather than a removal. `rooms.media` exists from 6.6 onward,
     * so this one path is right for every server new enough to matter and there is nothing to sniff.
     *
     * The shape the replacement imposes:
     *
     * 1. `rooms.media/:rid` takes the bytes and answers with a **temporary** file — it posts nothing
     *    and nobody in the room sees it. Unconfirmed, it expires after 24 hours and is discarded.
     * 2. `rooms.mediaConfirm/:rid/:fileId` turns that file into the message. The body is passed
     *    through as the message's own fields, so `msg` and `tmid` mean here exactly what they meant
     *    as form fields before — except `description`, which the endpoint peels off as the file's
     *    caption. We do not send one: the composer's text is the message, not a caption under it.
     *
     * What that costs is the old comment's promise, and it is worth being exact about which half
     * survives. A message and its picture still cannot be separated by somebody else's line arriving
     * between them — the message does not exist until step 2, and step 2 makes it whole. What is gone
     * is "a failed upload leaves nothing behind": a confirm that fails leaves an orphan in the
     * server's temporary uploads, invisible in the room and swept in a day. That is the better of the
     * two failures — the alternative is bytes in a room with no sentence explaining them — but it is
     * no longer nothing, so the error says which step fell over.
     */
    async upload(
        roomId: string,
        file: ChatAttachment,
        options: { markdown?: string; threadId?: string } = {}
    ): Promise<string | undefined> {
        return this.confirm(roomId, await this.store(roomId, file), options);
    }

    /**
     * The first half of {@link upload}: the bytes, as a **temporary** file that posts nothing. Answers
     * the file's id, which is what a courier records before the second half — so an answer to that
     * one lost on the way back can be checked for ({@link messageCarrying}) rather than repeated.
     * RocketChat posts a second message for a second confirmation of one file (measured on 8.9.0).
     */
    async store(roomId: string, file: ChatAttachment): Promise<string> {
        const form = new FormData();
        // Copied into a plain `ArrayBuffer` first: a `Uint8Array` may be backed by a `SharedArrayBuffer`,
        // which `Blob` does not accept, and the type system is right that we cannot know which this is.
        const bytes = new Uint8Array(file.content.byteLength);
        bytes.set(file.content);
        form.append("file", new Blob([bytes.buffer], { type: file.contentType }), file.filename);
        const room = encodeURIComponent(roomId);
        const sent = await this.rest.request(`api/v1/rooms.media/${room}`, { method: "POST", body: form }, 120_000);
        if (!sent.ok) {
            throw new Error(`RocketChat refused the upload (${await refusal(sent)})`);
        }
        // An unreadable body is one that names no file, which throws just below.
        const stored = (await sent.json().catch(() => undefined)) as { file?: { _id?: string } } | undefined;
        const fileId = stored?.file?._id;
        if (!fileId) {
            throw new Error("RocketChat took the upload and did not say which file it is");
        }
        return fileId;
    }

    /** The second half of {@link upload}: the stored file, posted as a message. */
    async confirm(
        roomId: string,
        fileId: string,
        options: { markdown?: string; threadId?: string } = {}
    ): Promise<string | undefined> {
        const confirmed = await this.rest.request(
            `api/v1/rooms.mediaConfirm/${encodeURIComponent(roomId)}/${encodeURIComponent(fileId)}`,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    ...(options.markdown ? { msg: options.markdown } : {}),
                    ...(options.threadId ? { tmid: options.threadId } : {})
                })
            },
            60_000
        );
        if (!confirmed.ok) {
            // Named apart from the upload above: the bytes did reach the server and are sitting in its
            // temporary uploads until they expire, which is a different thing to look for than a file
            // that never arrived.
            throw new Error(`RocketChat took the upload and refused to post it (${await refusal(confirmed)})`);
        }
        // As in `send`: the id of the message the upload became, for the caller that wants to point at
        // it afterwards. A body this cannot read is not a reason to call a successful upload failed.
        const body = (await confirmed.json().catch(() => undefined)) as { message?: { _id?: string } } | undefined;
        return body?.message?._id;
    }

    /**
     * The message in this room that carries an uploaded file, if one does — looked for among what
     * changed in the room since `since`, a page at most, which is the minutes around one send.
     */
    async messageCarrying(roomId: string, fileId: string, since: string): Promise<string | undefined> {
        const from = Date.parse(since);
        const query = new URLSearchParams({
            roomId,
            type: "UPDATED",
            next: String(Number.isFinite(from) ? from - 60_000 : Date.now() - 3_600_000),
            count: "100"
        });
        const answer = await this.rest.call<{ result?: { updated?: RawMessage[] } }>(`chat.syncMessages?${query}`);
        const carrying = (answer.result?.updated ?? []).find(
            (raw) =>
                raw.file?._id === fileId ||
                (raw as { files?: { _id?: string }[] }).files?.some((file) => file._id === fileId)
        );
        return carrying?._id;
    }

    /**
     * Tells an app that somebody pressed something it drew (ADR 0230): what RocketChat's own client
     * sends when a button in a message is clicked, from `useMessageBlockContextValue` in 8.8.1.
     *
     * Not under `api/v1`: the Apps-Engine has its own router at `/api/apps/ui.interaction/:appId`,
     * authenticated by the same two headers. `triggerId` is the client's own random id for the press —
     * an app that answers by opening a dialog names it back — so a fresh one per press is the contract.
     *
     * A 500 is the app failing or not being there. An app that is not installed answers `Cannot read
     * properties of undefined`, which is said as what it means; anything else is the app's own error.
     */
    async interact(request: ChatInteraction): Promise<UiAnswer> {
        return sendInteraction(this.rest, request);
    }

    /**
     * A press inside a form an app opened (ADR 0231): the same `blockAction`, aimed at the **view**.
     *
     * What RocketChat's own client sends for a button in a modal — "Add a choice" — and for a menu in a
     * row of the modal's actions. The app usually answers in the reply itself, with the form redrawn
     * (`modal.update`), which is why this needs no socket; one that opens a second form on the stream
     * instead is caught by the caller's {@link SurfaceListener}.
     */
    async viewAction(request: ViewActionRequest): Promise<UiAnswer> {
        return sendViewAction(this.rest, request);
    }

    /**
     * Submits a form (ADR 0231): `viewSubmit`, with what was filled in as `state[blockId][actionId]`.
     *
     * The view sent back is the app's own id and type, not the blocks: an app finds its form again by
     * `view.id` and reads `view.state`, and the blocks it drew are its own to remember. An answer of
     * `errors` is the app refusing a field; anything else is accepted.
     */
    async submitView(request: ViewSubmitRequest): Promise<UiAnswer> {
        return sendViewSubmit(this.rest, request);
    }

    /**
     * The slash commands this account can run here (ADR 0231), from `commands.list`.
     *
     * Not the ones RocketChat's client draws itself (`clientOnly` — `/shrug`, `/gimme`): there is
     * nothing on the server to run. An app's description and parameter hint come as keys into the app's
     * own translations (`app-<id>.cmd_description`), which `apps/languages` holds, English first; a
     * built-in's is a key into RocketChat's, which `readableDescription` turns into words where it can.
     */
    async commands(): Promise<ChatCommand[]> {
        return listCommands(this.rest);
    }

    /**
     * Runs a slash command in a room, as the account (ADR 0231). What it does is the command's: a
     * built-in acts at once, an app's usually opens a form, which arrives on the socket under the same
     * `triggerId` ({@link SurfaceListener}). A refusal is RocketChat's own words for it.
     */
    async runCommand(request: CommandRequest): Promise<void> {
        return runSlashCommand(this.rest, request);
    }

    /**
     * A socket that hears what an app sends this account while one gesture runs ({@link SurfaceListener}).
     * Ready — signed in and subscribed — when this resolves, so the REST call can go out after it.
     */
    async listenForSurfaces(): Promise<SurfaceListener> {
        assertAllowedHost(this.settings.url, allowedHosts);
        const session = await this.rest.login();
        return SurfaceListener.open({ url: this.settings.url, session });
    }

    async react(messageId: string, emoji: string, on: boolean): Promise<void> {
        await this.rest.call("chat.react", {
            method: "POST",
            body: JSON.stringify({ messageId, emoji, shouldReact: on })
        });
    }

    /**
     * Rewrites a message that has already been sent.
     *
     * `text`, and the room as well as the message — `chat.update` wants both, and it is the endpoint
     * RocketChat's own client uses, so the same rules apply to us as to anybody else: the server
     * refuses if this account did not write it, if editing is off, or if the window has closed. That
     * refusal is deliberately not pre-empted here beyond what {@link editing} reports, because the
     * clock that matters is the server's.
     */
    async edit(roomId: string, messageId: string, markdown: string): Promise<void> {
        await this.rest.call("chat.update", {
            method: "POST",
            body: JSON.stringify({ roomId, msgId: messageId, text: markdown })
        });
    }

    /**
     * The settings a client has to know in order to behave correctly: whether a message may be
     * edited and for how long, and the address this server calls itself by.
     *
     * From `settings.public`, which is what it says on the tin — no admin rights are needed for the
     * handful of settings a client must read. `Message_AllowEditing_BlockEditInMinutes` is **zero for
     * "no limit"**, which is RocketChat's own convention and not a missing value.
     *
     * **`Site_Url` is load-bearing for quoting.** A quote in RocketChat is a link to a message, and
     * the server only turns one into a quote when the link begins with exactly this address — measured:
     * the same link written against `127.0.0.1` instead of `localhost` posted as a bare link and no
     * quote at all, while the path after the host turned out not to matter in the slightest.
     *
     * A server that will not answer is treated as allowing editing with no limit — the permissive
     * answer, because the alternative is hiding a gesture that would have worked, and the server
     * refuses for itself either way. It leaves no site address, which turns quoting off rather than
     * sending a link built on a guess.
     *
     * **The upload policy is here for the same reason and is not permissive.** `rooms.upload` refuses
     * a type outside `FileUpload_MediaTypeWhiteList` or inside `FileUpload_MediaTypeBlackList` with a
     * flat `400 error-invalid-file-type`, and the stock blacklist is `image/svg+xml` — so a diagram,
     * whose best export is an SVG, was negotiated into a chat message and bounced. Guessing the raster
     * types instead would be a hardcoded list that is wrong on any instance configured differently;
     * these two settings are public, so the honest answer is to ask. A server that will not answer
     * leaves both empty, and `readUploadPolicy` supplies RocketChat's own defaults rather than
     * pretending everything is allowed.
     */
    async serverSettings(): Promise<{
        editing: { allowed: boolean; minutes: number };
        siteUrl: string;
        uploads: { allow: string[]; deny: string[] };
    }> {
        // `_id=a,b`, **not** the mongo-shaped `query=` this endpoint also documents. The query form is
        // accepted and ignored — measured against a 7.x server, which answered it with the first fifty
        // settings in alphabetical order, none of them the ones asked for. That reads as "editing is
        // unrestricted", which is exactly the wrong way for a silent failure to fall.
        const wanted = [
            "Message_AllowEditing",
            "Message_AllowEditing_BlockEditInMinutes",
            "Site_Url",
            "FileUpload_MediaTypeWhiteList",
            "FileUpload_MediaTypeBlackList"
        ];
        try {
            const answer = await this.rest.call<{ settings?: { _id?: string; value?: unknown }[] }>(
                `settings.public?_id=${wanted.map(encodeURIComponent).join(",")}`
            );
            const read = (id: string): unknown => answer.settings?.find((setting) => setting._id === id)?.value;
            const allowed = read("Message_AllowEditing");
            const minutes = read("Message_AllowEditing_BlockEditInMinutes");
            const site = read("Site_Url");
            return {
                editing: {
                    allowed: allowed !== false,
                    minutes: typeof minutes === "number" && minutes > 0 ? minutes : 0
                },
                siteUrl: typeof site === "string" ? site.replace(/\/+$/, "") : "",
                uploads: {
                    allow: mediaTypes(read("FileUpload_MediaTypeWhiteList")),
                    deny: mediaTypes(read("FileUpload_MediaTypeBlackList"))
                }
            };
        } catch {
            return { editing: { allowed: true, minutes: 0 }, siteUrl: "", uploads: { allow: [], deny: [] } };
        }
    }

    /**
     * Marks a room read, through the endpoint RocketChat's own sidebar uses when you click a room.
     *
     * `rid` rather than `roomId`, which the newer servers prefer: both are accepted today and only
     * `rid` is accepted by the older ones. They are validated as alternatives with no extra
     * properties allowed, so sending both to hedge is a request that satisfies neither.
     */
    async markRead(roomId: string): Promise<void> {
        await this.rest.call("subscriptions.read", {
            method: "POST",
            body: JSON.stringify({ rid: roomId })
        });
    }

    /**
     * Who this account is, from the session it already has.
     *
     * A login is made if there is not one yet — which is the same login every other call would have
     * made, so on a mirror pass this is free.
     */
    async whoami(): Promise<string> {
        return (await this.rest.login()).username;
    }

    /** The account's user id, off the same session — free for the same reason. */
    async whoamiId(): Promise<string> {
        return (await this.rest.login()).userId;
    }

    /**
     * The signed-in session, for the realtime socket to resume (`ddp.ts`).
     *
     * DDP's `login` takes the same `authToken` `/api/v1/login` hands back, so the socket costs no
     * second authentication and the stored credential — a password, or a personal access token —
     * never leaves this class. Shares the session every REST call uses, which is also what keeps a
     * reconnect from being a second login on a server that rate-limits them.
     */
    async session(): Promise<Session> {
        return this.rest.login();
    }

    /**
     * Ends this source's use of the account. **It deliberately keeps the session.**
     *
     * It used to drop the token, so that a mirror coming back from idle would not reuse one that had
     * been revoked while it slept. That reasoning was sound when a source was long-lived and wrong by
     * the time every gesture built its own: each of the dozen `finally { await source.close() }` in
     * this plugin threw away a session that had served exactly one action, and the next realtime
     * event or RPC call bought another. An account with rooms busy enough to coalesce separately
     * spent a sign-in per room — 28 of them in one minute, in the log that produced this — against a
     * default budget of ten a minute, and the 429 that came back said "refused the personal access
     * token", which is how a working credential came to look broken.
     *
     * Nothing is lost by keeping it. A revoked or expired session answers 401 on its next use and
     * `request` drops it there, for every source at once, which is the check the old line was
     * standing in for and a cheaper one: it costs a refused call rather than a sign-in per action.
     */
    async close(): Promise<void> {
        // Nothing to close: every call is an HTTP request, and the session outlives this source.
    }
}

/**
 * How a refusal should read in a log line: the status, and RocketChat's own word for it when there
 * is one.
 *
 * `404` alone is the whole of what this file's upload said while `rooms.upload` was gone from the
 * server, and it was indistinguishable from a room that does not exist — an afternoon went into
 * suspecting the token, which was fine. RocketChat answers a refusal it meant with
 * `{ success: false, errorType, error }` — `error-invalid-file-type` for a type outside the server's
 * whitelist, say — and answers a route it does not have with a bare page. Printing whichever is
 * there is the difference between "the server said no, and why" and "something said 404".
 */
async function refusal(response: Response): Promise<string> {
    // A body that is not JSON is the bare page of a missing route: the status alone is the answer.
    const body = (await response.json().catch(() => undefined)) as { error?: unknown; errorType?: unknown } | undefined;
    const said = [body?.errorType, body?.error].find((part) => typeof part === "string" && part.trim());
    return said ? `${response.status} ${String(said).trim()}` : String(response.status);
}

/** RocketChat keeps one history endpoint per room kind, and refuses the wrong one with a 403. */
function historyPath(kind: string): string {
    switch (kind) {
        case "d":
            return "im.history";
        case "p":
            return "groups.history";
        default:
            return "channels.history";
    }
}
