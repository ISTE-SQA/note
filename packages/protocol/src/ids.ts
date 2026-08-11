import { z } from "zod";

/**
 * Every entity in Note is identified by a UUIDv7. Time-ordered ids keep the container tree, the CRDT
 * update log and the search index naturally sorted by creation, which matters for pagination and for
 * compaction. They are opaque to clients.
 */
export const idSchema = z.uuid();

export type Id = string;

/** Ids are branded only at the type level, so they stay plain strings on the wire. */
export type UserId = Id;
export type ContainerId = Id;
export type SessionId = Id;
export type PluginId = string;
