/**
 * Which emoji this person actually uses — **recent and often**, as one decaying score per shortcode.
 *
 * Recency alone loses the one you use constantly the moment you try three others; frequency alone
 * freezes: a face used ten times last year outranks the one this conversation is about, for ever. So a
 * use is worth {@link FRESH} and every earlier use decays by {@link DECAY} — an exponential moving
 * score, which needs one number per emoji rather than a list of timestamps. Something used once today
 * sits above something used twice a month ago, and something used every day stays at the top.
 *
 * **In `localStorage`**: this is a fact about a pair of hands at one machine — not a preference worth
 * a row on the server, not worth a write per emoji, and not worth being wrong about if two windows
 * disagree. Every read is defensive: a private window, cleared site data and a full quota all make
 * this throw or answer nonsense, and none of them is a reason for a menu not to draw.
 *
 * **One record for every way of using an emoji**: a reaction (`rocketchat/src/lib/frequent.ts`), a pick
 * from the editor's `:emoji:` menu (`editor/emoji-complete.ts`) and a press in the phone keyboard's
 * panel (`KeyboardEmojiPanel.vue`) all count, and all three rank by it. Kept by bare name — `tada`,
 * never `:tada:` — so a reaction and a typed shortcode are one emoji.
 */

/** What one use is worth. Arbitrary, and only the ratio to {@link DECAY} means anything. */
const FRESH = 1;

/**
 * What every existing score is multiplied by when something is used. At 0.9 an emoji has to go about
 * twenty-two uses unused before one use of anything else overtakes it.
 */
const DECAY = 0.9;

/** Below this a score is noise, and keeping it is keeping a face somebody pressed once by mistake. */
const FLOOR = 0.05;

/** How many are kept. */
const KEPT = 40;

/** Shortcode → score, highest is used most. */
type EmojiScores = Readonly<Record<string, number>>;

/** One person's emoji use on this machine. */
interface EmojiUsage {
    /** Every score, read afresh; empty when storage is unavailable or holds nonsense. */
    scores(): EmojiScores;
    /** The shortcodes, highest score first and by name where two are level, so a row does not shuffle. */
    ranked(): string[];
    /** Records a use of `shortcode` (with or without colons) and ages everything else by one use. */
    remember(shortcode: string): void;
}

const KEY = "note.emoji.usage";

/**
 * Where the use was kept before it was one record (2026-11-24): the reaction picker's scores and the
 * phone panel's list of recent names. Read once into {@link KEY} when that is empty, so nobody's row of
 * favourites starts again from nothing.
 */
const OLD_SCORES = "note.rocketchat.reactions";
const OLD_RECENT = "note.keyboard.recent-emoji";

/** `:tada:` or `tada` → `tada`. */
function bare(shortcode: string): string {
    return shortcode.trim().replace(/^:|:$/g, "");
}

function parse(key: string): unknown {
    try {
        const raw = globalThis.localStorage?.getItem(key);
        return raw ? JSON.parse(raw) : undefined;
    } catch {
        return undefined;
    }
}

/** A stored score map, filtered rather than trusted: a NaN somebody edited in would sort nonsense. */
function scoresAt(key: string): Record<string, number> {
    const parsed = parse(key);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
    }
    const scores: Record<string, number> = {};
    for (const [code, score] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof score === "number" && Number.isFinite(score)) {
            scores[bare(code)] = (scores[bare(code)] ?? 0) + score;
        }
    }
    return scores;
}

/** The two records this one replaced, as scores: the recent list most recent first, decaying. */
function migrated(): Record<string, number> {
    const scores = scoresAt(OLD_SCORES);
    const recent = parse(OLD_RECENT);
    if (Array.isArray(recent)) {
        recent.forEach((name, index) => {
            if (typeof name === "string" && name) {
                scores[bare(name)] = (scores[bare(name)] ?? 0) + FRESH * DECAY ** index;
            }
        });
    }
    return scores;
}

function read(): Record<string, number> {
    return parse(KEY) === undefined ? migrated() : scoresAt(KEY);
}

function write(scores: Record<string, number>): void {
    try {
        globalThis.localStorage?.setItem(KEY, JSON.stringify(scores));
    } catch {
        // A quota, a private window, site data the browser will not keep: the menus still work, they
        // just start again tomorrow.
    }
}

function order(scores: EmojiScores): string[] {
    return Object.keys(scores).sort((left, right) => scores[right]! - scores[left]! || left.localeCompare(right));
}

/** This person's emoji use, shared by every picker and menu that offers emoji. */
export const emojiUse: EmojiUsage = {
    scores: () => read(),
    ranked: () => order(read()),
    remember(shortcode) {
        const name = bare(shortcode);
        if (!name) {
            return;
        }
        const next: Record<string, number> = {};
        for (const [code, score] of Object.entries(read())) {
            const decayed = score * DECAY;
            if (decayed >= FLOOR) {
                next[code] = decayed;
            }
        }
        next[name] = (next[name] ?? 0) + FRESH;
        write(
            Object.fromEntries(
                order(next)
                    .slice(0, KEPT)
                    .map((code) => [code, next[code]!])
            )
        );
    }
};
