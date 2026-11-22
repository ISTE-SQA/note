import { z } from "zod";

/**
 * `z.coerce.boolean()` is a trap for query strings: it applies JavaScript truthiness, so the string
 * "false" coerces to `true`. Query flags are therefore parsed explicitly.
 *
 * Shared by the query schemas of this package and not re-exported from its index: it is how a flag
 * is read here, not a wire type of its own.
 */
export const queryBoolean = z
    .union([z.boolean(), z.enum(["true", "false", "1", "0", ""])])
    .transform((value) => value === true || value === "true" || value === "1");
