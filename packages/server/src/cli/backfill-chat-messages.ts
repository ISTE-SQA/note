import { eq, isNotNull } from "drizzle-orm";
import pino from "pino";
import { ChatMessageProjection } from "../agent/message-projection.js";
import { loadConfig } from "../config.js";
import { AclService } from "../containers/acl.js";
import { ContentWriter } from "../containers/content.js";
import { ContainerService } from "../containers/service.js";
import { ContainerTypeRegistry } from "../containers/registry.js";
import { CrdtService } from "../crdt/service.js";
import { createDatabase } from "../db/index.js";
import { chatMessages, containers } from "../db/schema.js";

/**
 * Writes the documents for every message of every conversation that already exists (ADR 0051).
 *
 * The projection runs when a message settles, which covers every conversation from here on and none
 * of the ones already in the database. Without this a user finds that new chats have their messages
 * in the tree and old ones do not, which reads as a broken feature rather than as a feature with a
 * start date.
 *
 * The same shape as `tree:backfill`: idempotent and safe to run again, because a message that already
 * has a document is skipped by the `container_id` on its row.
 */

const log = pino({ level: process.env.LOG_LEVEL ?? "info" });

async function main(): Promise<void> {
    const config = loadConfig();
    const { db, close } = createDatabase(config);
    const crdt = new CrdtService(db, log);
    const acl = new AclService(db);
    const types = new ContainerTypeRegistry(db, log);
    // No tree service attached and nothing listening for its events: this process holds no sockets,
    // and the projection only needs somewhere to send the change events that nobody is here to hear.
    // The rows themselves are read by whichever server is asked for them next.
    const containerService = new ContainerService(db, acl, types, log);
    const projection = new ChatMessageProjection(db, containerService, log);
    // The markdown writer, with nothing to publish to: this process holds no sockets, and a running
    // server picks the updates up from the log the moment anybody subscribes.
    projection.attachContent(new ContentWriter({ crdt, acl, types, publish: () => {} }));

    // Deleted chats included: a conversation in the trash keeps its rows in the trash with it, and
    // reconciling one is what makes them exist to be restored alongside it.
    const live = await db
        .select({ id: containers.id })
        .from(containers)
        .where(eq(containers.type, "chat"))
        .orderBy(containers.createdAt);

    let failed = 0;
    for (const chat of live) {
        try {
            await projection.reconcile(chat.id);
        } catch (error) {
            failed += 1;
            log.error({ err: error, chatId: chat.id }, "could not write a chat's messages");
        }
    }

    const written = await db
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(isNotNull(chatMessages.containerId))
        .then((rows) => rows.length);

    await crdt.stop();
    await close();
    log.info({ chats: live.length, messages: written, failed }, "chat message backfill finished");
    if (failed > 0) {
        process.exitCode = 1;
    }
}

await main();
