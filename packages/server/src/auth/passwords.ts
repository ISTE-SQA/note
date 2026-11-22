import { hash, verify, type Algorithm } from "@node-rs/argon2";

/**
 * `Algorithm.Argon2id`, written as a literal: the enum is an ambient const enum, which cannot be
 * accessed as a value under `verbatimModuleSyntax`. The choice is asserted by {@link needsRehash},
 * which rejects any stored hash that is not `$argon2id$`.
 */
const argon2id = 2 as Algorithm;

/**
 * Argon2id with OWASP's second recommended profile (19 MiB, t=2, p=1). The parameters are embedded in
 * the PHC-encoded hash, so raising them later only affects new hashes; {@link needsRehash} spots the
 * old ones on the next successful login.
 */
const params = {
    algorithm: argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1
} as const;

/** An argon2id hash of a password, with the parameters above. */
export async function hashPassword(password: string): Promise<string> {
    return hash(password, params);
}

/** Whether a password matches a stored hash; a malformed hash is simply a mismatch. */
export async function verifyPassword(storedHash: string, password: string): Promise<boolean> {
    try {
        return await verify(storedHash, password);
    } catch {
        // A malformed hash is a corrupt row, not a valid login. Fail closed and stay quiet: the
        // caller reports "invalid credentials" either way, and saying more would be an oracle.
        return false;
    }
}

/**
 * Whether a stored hash should be redone at the next login: it is not argon2id, its memory or time
 * cost is below today's, or its parallelism differs from today's in either direction.
 */
export function needsRehash(storedHash: string): boolean {
    const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(storedHash);
    if (!match) {
        return true;
    }
    const [, memory, time, parallelism] = match;
    return (
        Number(memory) < params.memoryCost ||
        Number(time) < params.timeCost ||
        Number(parallelism) !== params.parallelism
    );
}

/**
 * Burns roughly the same time as a real verification. Called when the email does not exist, so that
 * response timing does not tell an attacker which addresses have accounts.
 */
export async function fakeVerify(): Promise<void> {
    await hash("timing-equalisation", params);
}
