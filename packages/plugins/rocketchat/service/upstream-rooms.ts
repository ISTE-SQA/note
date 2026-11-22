/**
 * The rooms somebody makes or opens upstream from Note: a direct message with a person, a channel, a
 * discussion under a room — each made on RocketChat, mirrored back by a pass, and answered with the
 * container the mirror keeps for it.
 *
 * A module of its own because the three share one shape ({@link openRoomUpstream}) and nothing else
 * in the service does.
 */
import { configText, type Container, type PluginRpcEnvelope } from "@note/protocol";
import type { RocketChatSource } from "./rocketchat.js";
import type { ServiceContext } from "./service-context.js";

/** A room made or opened upstream: its upstream id, and the container the mirror keeps for it if it has one yet. */
type OpenedRoom = { roomId: string; containerId: string | undefined };

/**
 * The container the mirror keeps for one upstream room, found by the id it files under `channelId`.
 *
 * Called straight after a sync by everything that makes a room upstream — a direct message, a
 * channel, a discussion — because "it exists on the server" is not yet an answer the browser can
 * open. Undefined is a real answer and not a failure: the room is there, and the subscription this
 * pass read may simply not have carried it yet.
 */
async function roomContainer(
    ctx: ServiceContext,
    serverId: string,
    upstreamRoomId: string
): Promise<string | undefined> {
    for await (const section of ctx.client.iterateChildren(serverId)) {
        if (section.type !== "rocketchat-group") {
            continue;
        }
        for await (const room of ctx.client.iterateChildren(section.id)) {
            if (configText(room, "channelId") === upstreamRoomId) {
                return room.id;
            }
        }
    }
    return undefined;
}

/**
 * Makes or opens a room upstream with `open` on a session to `server` (closed whatever happens), then
 * runs a mirror pass of the server, and answers the room's upstream id and the container the mirror
 * keeps for it ({@link roomContainer}).
 */
async function openRoomUpstream(
    ctx: ServiceContext,
    server: Container,
    open: (source: RocketChatSource) => Promise<string>
): Promise<OpenedRoom> {
    const source = await ctx.connect(server);
    let roomId: string;
    try {
        roomId = await open(source);
    } finally {
        await source.close();
    }
    await ctx.mirror().syncServer(server.id);
    return { roomId, containerId: await roomContainer(ctx, server.id, roomId) };
}

/**
 * "Start a chat with this person" — the direct room, opened upstream and mirrored back.
 *
 * Called on a **person** container. `im.create` is idempotent, so pressing the button twice
 * reaches the same conversation rather than making a second one; the sync afterwards is what
 * turns that room into a container the shell can open, and the answer is that container's id
 * so the browser can go straight there instead of hunting for it in the tree.
 */
export async function startDirectMessage(ctx: ServiceContext, envelope: PluginRpcEnvelope): Promise<OpenedRoom> {
    const person = await ctx.client.getContainer(envelope.containerId);
    if (person.type !== "rocketchat-user") {
        throw new Error("startDirectMessage must be called on a person");
    }
    const username = configText(person, "username");
    if (!username) {
        throw new Error("That person has no handle");
    }
    const server = await ctx.serverOf(person.id);
    // The room the mirror has just made (or already had), found by the upstream id it keeps.
    // Upstream knowing about it while this pass did not see it is a subscription that has not
    // landed yet, and the caller gets that truth rather than an id that is not one.
    return await openRoomUpstream(ctx, server, (source) => source.openDirect(username));
}

/**
 * Makes a channel — the one room somebody starts from nothing (§7.7).
 *
 * Called on the **server**, because that is what the permission question is about: making a
 * room is an act on the account, not on any room in it. The mirror pass afterwards is what
 * turns it into a container, and the answer is that container's id so the client can select
 * the room it just made instead of waiting for the next pass to put it in the rail.
 *
 * Not offered to the agent, and not by accident: §8's rule is that it may draft and never
 * act on somebody else's system, and a channel appearing in a company's RocketChat is about
 * as visible an act as this plugin has. There is no capability and no tool — the door is a
 * button a person presses.
 */
export async function createChannel(ctx: ServiceContext, envelope: PluginRpcEnvelope): Promise<OpenedRoom> {
    const payload = (envelope.payload ?? {}) as {
        name?: string;
        private?: boolean;
        topic?: string;
        members?: string[];
    };
    const server = await ctx.client.getContainer(envelope.containerId);
    if (server.type !== "rocketchat-server") {
        throw new Error("createChannel must be called on a server");
    }
    const name = (payload.name ?? "").trim();
    if (!name) {
        throw new Error("A channel needs a name");
    }
    return await openRoomUpstream(ctx, server, (source) =>
        source.createChannel({
            name,
            private: payload.private === true,
            topic: payload.topic?.trim() || undefined,
            members: payload.members?.filter((entry) => entry.trim().length > 0)
        })
    );
}

/**
 * Starts a discussion under a room — the tangent that would otherwise take the channel over.
 *
 * Called on the **channel** it hangs off, which is both the permission question and half the
 * arguments: `prid` is that room's upstream id. `parentMessageId` is optional and is what
 * makes "start a discussion about *this* message" different from starting one about nothing —
 * RocketChat marks the message, so the channel keeps a pointer to where the conversation went.
 *
 * A discussion under a discussion is refused here rather than upstream, because RocketChat's
 * own answer to it is a 400 with a message nobody can act on.
 */
export async function createDiscussion(ctx: ServiceContext, envelope: PluginRpcEnvelope): Promise<OpenedRoom> {
    const payload = (envelope.payload ?? {}) as {
        name?: string;
        message?: string;
        parentMessageId?: string;
        members?: string[];
    };
    const { channel: room, channelId } = await ctx.upstreamChannel(envelope.containerId, "createDiscussion");
    if (configText(room, "parentRoomId")) {
        throw new Error("A discussion cannot hang off another discussion");
    }
    const name = (payload.name ?? "").trim();
    if (!name) {
        throw new Error("A discussion needs a name");
    }
    const server = await ctx.serverOf(room.id);
    return await openRoomUpstream(ctx, server, (source) =>
        source.createDiscussion({
            parentRoomId: channelId,
            name,
            parentMessageId: payload.parentMessageId?.trim() || undefined,
            message: payload.message?.trim() || undefined,
            members: payload.members?.filter((entry) => entry.trim().length > 0)
        })
    );
}
