// Types only, as in the documents that use it: this package holds no runtime Loro.
import type { LoroMap } from "loro-crdt";

/**
 * Reading plain values back out of a Loro map, for the document layouts in this package.
 *
 * Read rather than trusted: what is on the other side of the socket was written by a peer, which may
 * be an older version of this code, so every value is checked for its shape on the way out.
 */

/** A Loro map whose values are plain records, as the document layouts write them. */
export type AnyMap = LoroMap<Record<string, unknown>>;

/** The value as a plain object, or `undefined` when it is not one (an array, `null`, a scalar). */
export function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** The value when it is a non-empty string, otherwise `undefined`. */
export function str(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Every entry of a map whose value is a plain record, in key order. */
export function entries(map: AnyMap): [string, Record<string, unknown>][] {
    const plain = record(map.toJSON()) ?? {};
    return Object.entries(plain)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .flatMap(([id, value]) => {
            const data = record(value);
            return data ? [[id, data] as [string, Record<string, unknown>]] : [];
        });
}
