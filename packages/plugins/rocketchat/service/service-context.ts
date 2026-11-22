/**
 * What the service's RPC handlers share with its entry point (`main.ts`), which owns all of it: the
 * platform client, the logger, the one mirror, and the few steps every gesture on a room begins with.
 *
 * A module of its own so that the handler families in their own files (`sending.ts`,
 * `upstream-rooms.ts`, `message-actions.ts`) are given one explicit object rather than six parameters,
 * and none of them can build a second mirror.
 */
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import type { Container } from "@note/protocol";
import type { ChatMirror } from "./mirror.js";
import type { RocketChatSource } from "./rocketchat.js";

/** The service's shared parts, as `main.ts` hands them to a handler module. */
export interface ServiceContext {
    client: PluginServiceClient;
    logger: Logger;
    /** The mirror, built the first time anything needs it — one per process, whoever asks. */
    mirror(): ChatMirror;
    /** The account a container belongs to, found by walking up (`serverOf` in `main.ts`). */
    serverOf(containerId: string): Promise<Container>;
    /** A signed-in source for one server container, from its own config and its own secrets. */
    connect(server: Container): Promise<RocketChatSource>;
    /** Reads back the one room an action just wrote to, waiting a few seconds at most. */
    echo(serverId: string, room: Container): Promise<void>;
    /** The channel container named, with its upstream room id; throws for any other container. */
    upstreamChannel(containerId: string, action: string): Promise<{ channel: Container; channelId: string }>;
}
