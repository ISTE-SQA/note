# 0121 — A stored config is not text, and a mirror that writes on every pass never stops

- **Status:** accepted
- **Date:** 2026-09-05
- **Related:** [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), [0110](0110-a-growing-value-is-never-the-unit-of-a-repeated-write.md), [0023](0023-a-plugin-offers-actions-and-bulk-work-is-a-paced-job.md), [0010](0010-an-account-is-a-container-and-its-secrets-are-not.md)

## Context

A window with one PDF open made `GET /api/containers/<id>` once a second, for ever, for a
`rocketchat-server` container. The RocketChat mirror was rewriting that container and all six of its
people about once a second with a config that never changed; each write is a revision, a
`containerChanged` frame to every subscribed window and a refetch in each. The MediaWiki mirror did a
slower version of the same thing.

Both mirrors had a guard against exactly this, spelled `JSON.stringify(left) === JSON.stringify(right)`.
**A container's config is a Postgres `jsonb` column, and `jsonb` does not keep key order** — it stores
keys sorted by length, then bytewise. `{ allow, deny }` comes back as `{ deny, allow }`, so the guard was
false on every pass for nearly every config. The server container was worse: the mirror reacts to
`onContainerChanged` on a `rocketchat-server` with a full pass, which ends in the settings write — the
write started the pass that made the write.

It survived the whole test suite, because each mirror's fake platform was a `Map` of JavaScript objects
that handed a config back in the order it was given.

## Decision

1. **A stored config is compared structurally, never as text.** `sameConfig` in
   `@note/plugin-sdk-server` (`src/config-equal.ts`) canonicalises key order at every depth and compares.
   **Array order is kept** — it is content; key order is not information. Both mirrors' guards use it.
2. **A test double for the platform stores what the platform stores.** Every fake platform writes configs
   through `jsonbOrder` (exported beside `sameConfig`), which reorders keys as the column does, so a guard
   that depends on key order fails in the suite. Any future fake must do the same.
3. **A service that listens to a container type it also writes must write only when the meaning has
   changed.** The write is the trigger, so a guard wrong in the "changed" direction is not a wasted
   request but an unbounded loop, whose only visible symptom is that the product feels slow.

## Consequences

- An idle browser with a mirrored RocketChat account went from 91 requests a minute (84 refetches) to the
  health poll alone.
- A change that is _only_ a key reordering is not written; the storage does not preserve key order, so
  there is no such change to lose.
- `JSON.stringify` equality stays right for values that never went through the database (an in-memory
  settings fingerprint, two upstream payloads). **It is wrong for anything read back out of a container.**
