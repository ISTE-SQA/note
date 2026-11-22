import type { Container } from "./containers.js";

/**
 * A container's config as a record to read keys from: `{}` for a container that has none (`null`).
 * Read-only use only — the `{}` is fresh, so writing into it writes nowhere.
 */
export function configOf(container: Pick<Container, "config">): Record<string, unknown> {
    return (container.config as Record<string, unknown> | null) ?? {};
}

/** The string a container's config holds under `key`, or `""` when it holds anything else or nothing. */
export function configText(container: Pick<Container, "config">, key: string): string {
    const config = configOf(container);
    return typeof config[key] === "string" ? (config[key] as string) : "";
}
