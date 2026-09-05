/**
 * Whether a container's config already says what a mirror pass is about to write.
 *
 * Every mirror needs this and every mirror needs it to be **right**, because a write that changes
 * nothing is not free: it bumps the container's revision, wakes every browser subscribed to that
 * tree, and — for a service that also listens to the type it writes — arrives back at its own
 * `onContainerChanged`, which starts the pass that writes again. That is a loop with no exit, paced
 * only by how long a pass takes.
 *
 * The obvious spelling, `JSON.stringify(a) === JSON.stringify(b)`, is wrong here for a reason that is
 * invisible at the call site: a config **round-trips through Postgres `jsonb`**, which does not
 * preserve key order. It stores keys sorted by length and then by bytes, so the object a service
 * built as `{ allow, deny }` comes back as `{ deny, allow }` and stringifies differently while saying
 * exactly the same thing. The comparison is then false on every pass, forever, for configs that never
 * change — which is how an idle RocketChat account came to rewrite its server container and all six
 * of its people roughly once a second.
 *
 * So the comparison is **structural**: key order is not information, array order is.
 */
export function sameConfig(left: unknown, right: unknown): boolean {
    return canonical(left) === canonical(right);
}

/** `JSON.stringify` with object keys in a fixed order at every depth. */
function canonical(value: unknown): string {
    return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        // An array's order *is* its content — the order of `deny` matters, the order of the keys
        // around it does not — so this recurses into the elements and leaves them where they are.
        return value.map(sortKeys);
    }
    if (value === null || typeof value !== "object") {
        return value;
    }
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
        // `undefined` is dropped by `JSON.stringify` in an object and is not representable in `jsonb`
        // at all, so a key holding it must not make the two sides differ: one is about to be written
        // and will lose the key, the other has already been stored and lost it.
        if (source[key] !== undefined) {
            sorted[key] = sortKeys(source[key]);
        }
    }
    return sorted;
}

/**
 * A config as the platform's storage hands it back — the same fact as {@link sameConfig}, from the
 * other side.
 *
 * A container's config is a Postgres `jsonb` column, and `jsonb` does not keep the key order it was
 * given: it stores keys sorted by **length first and then bytewise**, which is why an object written
 * as `{ allow, deny }` is read back as `{ deny, allow }`. Nothing in the product should care, and
 * {@link sameConfig} is what makes sure nothing does.
 *
 * It is exported for the **test doubles**. A fake platform that is a `Map` of JavaScript objects
 * hands a config back in exactly the order it was given, so a guard that depends on key order passes
 * every test and loops in production — which is how an idle RocketChat mirror ran at a write a second
 * behind a green suite. A fake that stores `jsonbOrder(config)` is one that can fail.
 */
export function jsonbOrder<T>(value: T): T {
    return reorder(value) as T;
}

function reorder(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(reorder);
    }
    if (value === null || typeof value !== "object") {
        return value;
    }
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source).sort((left, right) =>
        left.length === right.length ? (left < right ? -1 : left > right ? 1 : 0) : left.length - right.length
    );
    const ordered: Record<string, unknown> = {};
    for (const key of keys) {
        ordered[key] = reorder(source[key]);
    }
    return ordered;
}
