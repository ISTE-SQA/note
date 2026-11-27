/**
 * The gateway's clocks (ADR 0042): how long the socket to the server may be silent, slow to open or
 * late to be judged, and how often an HTTP answer may start a new attempt.
 *
 * A module of their own because they are a table, and because a test runs the same gateway on
 * clocks of milliseconds by overriding them (`GatewayOptions.timing`).
 */

/**
 * Noticing that the socket to the server has stopped working.
 *
 * **The window cannot notice this, and that is the whole problem.** The browser client grew a
 * heartbeat for exactly this reason — a socket whose network has gone does not fire `close`, it sits
 * in `OPEN` until TCP gives up — and in the desktop app that lesson landed on the wrong socket. The
 * window's socket ends *here*, in this process, on loopback, and stays cheerfully open no matter what
 * has happened to the network. The socket that can actually die is this one, and until now it had no
 * heartbeat, no deadline on connecting, and only a `close` event to schedule the next attempt.
 *
 * So a network cut at the network layer left an upstream in `OPEN` for ever. Nothing closed, so
 * nothing retried, and `connectUpstream` refuses to make a second one while the first exists: the app
 * stopped syncing permanently and said nothing, while the window showed an open socket and — once the
 * HTTP probe got through again — a green dot. Reported as "even after waiting for 2min it does not
 * reconnect automatically", and as a pseudo-online mode. Quitting and reopening fixed it, because
 * that is the only thing that ever built a new socket.
 *
 * Armed once and disarmed by **any** inbound frame, for the reason the client's version records: what
 * is being measured is silence, not the fate of one particular ping.
 */
const heartbeatMs = 10_000;
const pongTimeoutMs = 20_000;
/**
 * And how long one attempt may take before it is abandoned.
 *
 * A connection into a black hole never opens and never fails — it sits in `CONNECTING` for as long as
 * the operating system allows, holding the one upstream slot, so the retry ladder stops after a single
 * rung and does so invisibly.
 */
const openTimeoutMs = 25_000;
/**
 * The floor under {@link SyncGateway.serverAnswered}, so HTTP traffic cannot become a retry storm.
 *
 * Short, because the shell's probe is what usually carries the proof and it comes round every four
 * seconds — so this is not the thing setting the pace, it is only the thing stopping a busy window
 * from setting one. It was five seconds, which added itself to the probe's interval and made coming
 * back take twice as long as it needed to.
 */
const nudgeFloorMs = 2_000;
/**
 * How long an attempt may go unwelcomed before an HTTP answer is allowed to replace it.
 *
 * {@link SyncGateway.serverAnswered} used to replace any attempt older than {@link nudgeFloorMs} — two
 * seconds — on the reasoning that an attempt the network has just outlived is stuck. But an attempt is
 * also two seconds old whenever the handshake simply takes two seconds: TLS through a VPN, a server
 * that is busy, or this process being in the middle of a copy. And HTTP answers never stop arriving
 * while a window is open — the shell's probe alone is every four seconds, and a copy's walk is many a
 * second — so each one killed the handshake that was about to succeed and started another, for as
 * long as the app ran. The window said "Reconnecting" with the server answering every request, which
 * is the report this exists for.
 *
 * Half of {@link openTimeoutMs}: long past any handshake that is going somewhere, and still well ahead
 * of the deadline that would have ended a truly stuck one anyway.
 */
const staleAttemptMs = 15_000;
/**
 * How late a deadline may fire before it is taken as this process having been busy, not the server silent.
 *
 * A timer that fires this much after it was due fired because the event loop could not run it — the
 * copy writing, a sweep, a garbage collection — and every frame that arrived meanwhile is still unread
 * in the socket's buffer. Judging the server by a silence this process imposed on itself dropped a
 * working socket at exactly the moment it was busiest, and the next connection asked for the whole
 * push again.
 */
const stallSlackMs = 1_000;

/** The gateway's clocks, overridable so a test can run them in milliseconds rather than seconds. */
export interface GatewayTiming {
    heartbeatMs: number;
    pongTimeoutMs: number;
    openTimeoutMs: number;
    nudgeFloorMs: number;
    staleAttemptMs: number;
    stallSlackMs: number;
}

/** The clocks a running app uses; a test overrides any of them. */
export const defaultTiming: GatewayTiming = {
    heartbeatMs,
    pongTimeoutMs,
    openTimeoutMs,
    nudgeFloorMs,
    staleAttemptMs,
    stallSlackMs
};
