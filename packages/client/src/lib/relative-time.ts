import type { UseTimeAgoMessages, UseTimeAgoUnitNamesDefault } from "@vueuse/core";

/**
 * How long ago, in as few characters as it can be said.
 *
 * Every timestamp in this shell sits in a **column beside something more important** — the run it
 * belongs to, the notification it dates, the search hit it freshens. "about 2 hours ago" is fifteen
 * characters of a phrase whose information content is two, and in a 320px panel it is the thing that
 * takes the width away from the sentence a person is actually reading. Worse, it wraps: "last week"
 * over two lines made every deduplicated notification row twice as tall as the ones around it.
 *
 * So the unit is abbreviated and "ago" is dropped. Dropping it is safe because the tense is carried
 * by the other direction: a moment still to come reads "in 5 min", and everything without "in" is
 * behind us. The exact instant is one hover away in every case (`RelativeTime.vue`), which is what
 * makes the short form a summary rather than a loss.
 *
 * The abbreviations are the ones a person reads without deciding to: `min`, `h`, `d`, `wk`, `mo`,
 * `yr`. Not `m` — that is the one that has to be told apart from months at a glance.
 */
export const shortTimeAgo: UseTimeAgoMessages<UseTimeAgoUnitNamesDefault> = {
    justNow: "now",
    // No "ago". See above.
    past: (value) => value,
    future: (value) => `in ${value}`,
    invalid: "",
    second: (n) => `${n} s`,
    minute: (n) => `${n} min`,
    hour: (n) => `${n} h`,
    day: (n) => `${n} d`,
    week: (n) => `${n} wk`,
    month: (n) => `${n} mo`,
    year: (n) => `${n} yr`
};
