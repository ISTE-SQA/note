import { pluginManifestSchema, type PluginManifest } from "@note/protocol";
import type { PluginRow } from "../db/schema.js";

/**
 * The stored manifest, re-read as its type.
 *
 * It is a **parse**, not a cast, and the difference is the manifest schema growing a field. A row
 * installed a version ago was validated against the schema of the day, so it is missing whatever has
 * been added since — `structural` was the first — and every consumer downstream, including the
 * response serializers, expects the current shape. Parsing here is what applies the new defaults to
 * old rows, so adding an optional field to the manifest never needs a data migration.
 *
 * A row that fails is a row that was written by something other than `install`, and it throws.
 */
export function manifestOf(row: PluginRow): PluginManifest {
    return pluginManifestSchema.parse(row.manifest);
}
