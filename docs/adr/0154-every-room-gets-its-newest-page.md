# 0154 — Every room gets its newest page, behind the chat server's rate limiter

- **Status:** superseded by [0069](0069-rocketchat-follows-the-socket-and-imports-rooms-in-order.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-13
- **Amends:** §7.7 "never bulk-load on startup", as far as one page per room;
  [ADR 0069](0069-a-socket-says-which-room-to-read.md) — realtime decides when to look

## Context

Three reports arrived together, and they had one cause.

- **Sending a message failed, having already sent.** `send` ran a full pass to read the message back.
  A pass asks `chat.syncMessages` once per opened room, and RocketChat limits every REST endpoint to
  ten calls a minute per account by default. An account with a dozen rooms open got a 429 partway
  through, the RPC threw, and the browser was told the send failed.
- **Rooms stayed in the wrong place in the rail.** A pass wrote each room's row (which holds `lastAt`,
  what the rail sorts by) and read its messages in the same loop. The 429 ended the pass there, so
  every room after that point kept an old `lastAt`. That happened on every pass, so nothing ever fixed it.
- **The desktop app said "offline" while a room was loading.** A page of history can take longer than
  ten seconds when it has to wait for the rate limiter. The platform stopped waiting for the plugin
  service after ten seconds, and so did the desktop proxy, which then took the silence to mean the
  server was gone.

A room nobody had opened also had no messages at all, so it could not be read, or put in order, until
it was clicked.

## Decision

1. **The REST client waits out the rate limiter.** It reads `X-RateLimit-Remaining` and
   `X-RateLimit-Reset` for each server, account and endpoint. It waits before a call it already knows
   would be refused, and retries a 429 twice. No single wait is longer than a minute.
2. **A pass writes every room's row before it reads any messages**, and a room that fails to read is
   logged and skipped rather than ending the pass.
3. **A pass skips a room whose last message has not moved** since this service last read it, for up
   to an hour. That state is kept in memory, so a restart reads every room once.
4. **An action reads back only its own room** (`send`, `edit`, `react`). It waits at most five seconds
   and never fails the action.
5. **Every room gets its newest page (100 messages by default) in the background.** Rooms are queued
   one at a time, newest first, behind the pass. A room someone has already opened is left alone.
6. **The platform waits two minutes for a plugin service**, and the desktop proxy gives
   `POST /api/plugins/:id/rpc` just over that before it counts the silence as evidence.

## Consequences

- An edit or a reaction made while the socket was down can take up to an hour to arrive in a room
  where nothing new has been said.
- Adding an account with a hundred rooms costs a hundred history requests. At the default limit they
  arrive over about ten minutes, which the rate limiter now makes safe rather than a burst.
- A plugin service that genuinely hangs takes two minutes to surface as an error, not ten seconds.
- Point 6 lives in the desktop main process, so it reaches installed apps only with the next installer.
