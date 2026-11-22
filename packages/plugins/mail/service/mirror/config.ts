import { configOf, type Container } from "@note/protocol";

/**
 * Reading what the mirror keeps on its containers: a typed field of a `config`, the folders an
 * account's settings untick, and the folder roles whose mail is kept apart.
 *
 * A module of its own because every part of the mirror asks these questions of the same containers,
 * and each answer has to be read the same way wherever it is asked.
 */

/** The string at `key` in the container's config, or `undefined` when it holds anything else. */
export function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

/** The number at `key` in the container's config, or `undefined` when it holds anything else. */
export function numberAt(container: Container, key: string): number | undefined {
    const value = configOf(container)[key];
    return typeof value === "number" ? value : undefined;
}

/** The strings of the array at `key` in the container's config; empty when there is no array. */
export function stringsAt(container: Container, key: string): string[] {
    const value = configOf(container)[key];
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** The folders an account's settings untick, by upstream path (ADR 0155). */
export function hiddenPaths(account: Container): Set<string> {
    const raw = configOf(account).hiddenFolders;
    return new Set(Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : []);
}

/**
 * Folders whose mail does not rejoin a conversation somewhere else (ADR 0164).
 *
 * A conversation is account-wide (ADR 0027), which is right for `Sent` and wrong for these two. A mail
 * deleted out of a conversation would otherwise be filed straight back into it a minute later, from
 * Trash, and it would not have left anywhere anybody looks. So mail in Trash and Junk is kept in
 * conversations of their own, in the folder.
 */
export const isolatedRoles = new Set(["trash", "junk"]);
