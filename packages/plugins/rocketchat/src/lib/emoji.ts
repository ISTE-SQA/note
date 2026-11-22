import { emojiNamed } from "@note/editor-model";

/**
 * The emoji a reaction can be, by the names RocketChat knows them by.
 *
 * ## Why there is a table here at all
 *
 * A reaction on the wire is a **shortcode** — `:thumbsup:`, colons included — and nothing else. To
 * offer a choice, something has to know which shortcodes exist and what each one looks like; to draw
 * what came back from somebody else's client, something has to turn a shortcode into a character.
 * RocketChat's server will not say: `settings.public` carries no emoji list, and `emoji-custom.list`
 * is only the ones an administrator uploaded. So the list is here.
 *
 * **Every name in it has been posted to a real RocketChat and accepted** (`scratchpad/emojicheck.mjs`
 * reacts with each one in turn and reports the refusals). That matters more than it sounds: the names
 * are JoyPixels', they are *nearly* GitHub's, and the handful that differ — `:thumbsup:` against
 * `:+1:`, `:slight_smile:` against `:slightly_smiling_face:` — are exactly the ones a person would
 * guess wrong. A shortcode the server refuses is a reaction that silently does not happen.
 *
 * ## Why not every emoji
 *
 * There are several thousand, and a picker with several thousand in it is a picker nobody scrolls.
 * These are the ones people actually press in a working conversation, grouped the way every emoji
 * picker groups them, and the search covers names *and* the keywords beside them — so "ok" finds
 * `:ok_hand:` and "yes" finds `:white_check_mark:`. A reaction somebody else's client sent that is not
 * in this table still shows: {@link ReactionMark} falls back to the name, which is what it always did.
 */

export interface Emoji {
    /** `:thumbsup:`, colons included — exactly what goes on the wire. */
    shortcode: string;
    /** The character to draw. */
    char: string;
    /** Extra words to find it by, beyond its own name. */
    keywords?: string;
}

export interface EmojiSection {
    /** What the group is called in the picker. */
    title: string;
    emoji: Emoji[];
}

export const EMOJI_SECTIONS: EmojiSection[] = [
    {
        title: "Reactions",
        emoji: [
            { shortcode: ":thumbsup:", char: "👍", keywords: "+1 yes agree like ok good" },
            { shortcode: ":thumbsdown:", char: "👎", keywords: "-1 no disagree bad" },
            { shortcode: ":heart:", char: "❤️", keywords: "love red" },
            { shortcode: ":tada:", char: "🎉", keywords: "party celebrate shipped hooray" },
            { shortcode: ":fire:", char: "🔥", keywords: "hot burn lit" },
            { shortcode: ":rocket:", char: "🚀", keywords: "ship launch deploy fast" },
            { shortcode: ":eyes:", char: "👀", keywords: "look watching review" },
            { shortcode: ":white_check_mark:", char: "✅", keywords: "done yes tick check green" },
            { shortcode: ":x:", char: "❌", keywords: "no wrong cross fail" },
            { shortcode: ":warning:", char: "⚠️", keywords: "careful caution danger" },
            { shortcode: ":pray:", char: "🙏", keywords: "please thanks thank you" },
            { shortcode: ":clap:", char: "👏", keywords: "applause well done bravo" },
            { shortcode: ":100:", char: "💯", keywords: "hundred perfect exactly" },
            { shortcode: ":ok_hand:", char: "👌", keywords: "fine good perfect" },
            { shortcode: ":thinking:", char: "🤔", keywords: "hmm consider unsure" },
            { shortcode: ":raised_hands:", char: "🙌", keywords: "hooray celebrate praise" }
        ]
    },
    {
        title: "Faces",
        emoji: [
            { shortcode: ":grinning:", char: "😀", keywords: "happy smile" },
            { shortcode: ":smile:", char: "😄", keywords: "happy joy" },
            { shortcode: ":grin:", char: "😁", keywords: "happy teeth" },
            { shortcode: ":laughing:", char: "😆", keywords: "haha lol" },
            { shortcode: ":sweat_smile:", char: "😅", keywords: "phew relief nervous" },
            { shortcode: ":joy:", char: "😂", keywords: "lol crying laughing" },
            { shortcode: ":rofl:", char: "🤣", keywords: "lol rolling floor" },
            { shortcode: ":slight_smile:", char: "🙂", keywords: "smile polite" },
            { shortcode: ":upside_down:", char: "🙃", keywords: "irony sarcasm" },
            { shortcode: ":wink:", char: "😉", keywords: "joke flirt" },
            { shortcode: ":blush:", char: "😊", keywords: "shy happy" },
            { shortcode: ":heart_eyes:", char: "😍", keywords: "love adore" },
            { shortcode: ":sunglasses:", char: "😎", keywords: "cool" },
            { shortcode: ":smirk:", char: "😏", keywords: "smug" },
            { shortcode: ":neutral_face:", char: "😐", keywords: "meh blank" },
            { shortcode: ":expressionless:", char: "😑", keywords: "blank unimpressed" },
            { shortcode: ":unamused:", char: "😒", keywords: "meh unimpressed" },
            { shortcode: ":sweat:", char: "😓", keywords: "nervous worried" },
            { shortcode: ":cry:", char: "😢", keywords: "sad tear" },
            { shortcode: ":sob:", char: "😭", keywords: "crying sad" },
            { shortcode: ":scream:", char: "😱", keywords: "shock fear oh no" },
            { shortcode: ":confused:", char: "😕", keywords: "unsure puzzled" },
            { shortcode: ":worried:", char: "😟", keywords: "concerned" },
            { shortcode: ":rage:", char: "😡", keywords: "angry furious" },
            { shortcode: ":sleeping:", char: "😴", keywords: "tired zzz" },
            { shortcode: ":nerd:", char: "🤓", keywords: "glasses clever" },
            { shortcode: ":partying_face:", char: "🥳", keywords: "celebrate party" },
            { shortcode: ":zipper_mouth:", char: "🤐", keywords: "quiet secret" },
            { shortcode: ":shushing_face:", char: "🤫", keywords: "quiet secret hush" },
            { shortcode: ":face_with_monocle:", char: "🧐", keywords: "inspect examine" },
            { shortcode: ":exploding_head:", char: "🤯", keywords: "mind blown wow" },
            { shortcode: ":hot_face:", char: "🥵", keywords: "hot overwhelmed melting" }
        ]
    },
    {
        title: "People",
        emoji: [
            { shortcode: ":wave:", char: "👋", keywords: "hello goodbye hi" },
            { shortcode: ":point_up:", char: "☝️", keywords: "this above attention" },
            { shortcode: ":point_right:", char: "👉", keywords: "this that direction" },
            { shortcode: ":muscle:", char: "💪", keywords: "strong effort" },
            { shortcode: ":v:", char: "✌️", keywords: "peace victory" },
            { shortcode: ":fingers_crossed:", char: "🤞", keywords: "hope luck" },
            { shortcode: ":handshake:", char: "🤝", keywords: "deal agree" },
            { shortcode: ":writing_hand:", char: "✍️", keywords: "note write" },
            { shortcode: ":facepalm:", char: "🤦", keywords: "oh no obviously" },
            { shortcode: ":shrug:", char: "🤷", keywords: "dunno whatever" },
            { shortcode: ":dancer:", char: "💃", keywords: "celebrate dance" },
            { shortcode: ":ghost:", char: "👻", keywords: "spooky boo" },
            { shortcode: ":alien:", char: "👽", keywords: "space ufo" },
            { shortcode: ":robot:", char: "🤖", keywords: "bot machine agent" },
            { shortcode: ":skull:", char: "💀", keywords: "dead rip" },
            { shortcode: ":poop:", char: "💩", keywords: "rubbish bad" }
        ]
    },
    {
        title: "Work",
        emoji: [
            { shortcode: ":bulb:", char: "💡", keywords: "idea light" },
            { shortcode: ":memo:", char: "📝", keywords: "note write document" },
            { shortcode: ":books:", char: "📚", keywords: "read docs" },
            { shortcode: ":chart_with_upwards_trend:", char: "📈", keywords: "up growth metrics" },
            { shortcode: ":bar_chart:", char: "📊", keywords: "metrics data" },
            { shortcode: ":pushpin:", char: "📌", keywords: "pin important" },
            { shortcode: ":paperclip:", char: "📎", keywords: "attach file" },
            { shortcode: ":calendar:", char: "📆", keywords: "date meeting schedule" },
            { shortcode: ":alarm_clock:", char: "⏰", keywords: "time reminder late" },
            { shortcode: ":hourglass:", char: "⌛", keywords: "waiting time" },
            { shortcode: ":mag:", char: "🔍", keywords: "search look find" },
            { shortcode: ":lock:", char: "🔒", keywords: "secure private" },
            { shortcode: ":key:", char: "🔑", keywords: "access secret" },
            { shortcode: ":hammer:", char: "🔨", keywords: "build fix" },
            { shortcode: ":wrench:", char: "🔧", keywords: "fix tool config" },
            { shortcode: ":gear:", char: "⚙️", keywords: "settings config" },
            { shortcode: ":bug:", char: "🐛", keywords: "defect issue" },
            { shortcode: ":computer:", char: "💻", keywords: "laptop code" },
            { shortcode: ":iphone:", char: "📱", keywords: "mobile phone" },
            { shortcode: ":envelope:", char: "✉️", keywords: "mail message" },
            { shortcode: ":telephone:", char: "☎️", keywords: "call phone" },
            { shortcode: ":package:", char: "📦", keywords: "release ship box" },
            { shortcode: ":wastebasket:", char: "🗑️", keywords: "delete bin trash" },
            { shortcode: ":construction:", char: "🚧", keywords: "wip work in progress" }
        ]
    },
    {
        title: "Symbols",
        emoji: [
            { shortcode: ":star:", char: "⭐", keywords: "favourite good" },
            { shortcode: ":sparkles:", char: "✨", keywords: "new shiny magic" },
            { shortcode: ":zap:", char: "⚡", keywords: "fast lightning power" },
            { shortcode: ":boom:", char: "💥", keywords: "crash explode broken" },
            { shortcode: ":question:", char: "❓", keywords: "ask unsure" },
            { shortcode: ":exclamation:", char: "❗", keywords: "important attention" },
            { shortcode: ":heavy_plus_sign:", char: "➕", keywords: "add more plus" },
            { shortcode: ":arrow_up:", char: "⬆️", keywords: "up above" },
            { shortcode: ":arrow_down:", char: "⬇️", keywords: "down below" },
            { shortcode: ":recycle:", char: "♻️", keywords: "reuse refactor" },
            { shortcode: ":no_entry:", char: "⛔", keywords: "stop blocked" },
            { shortcode: ":green_heart:", char: "💚", keywords: "love green" },
            { shortcode: ":blue_heart:", char: "💙", keywords: "love blue" },
            { shortcode: ":purple_heart:", char: "💜", keywords: "love purple" },
            { shortcode: ":broken_heart:", char: "💔", keywords: "sad breakup" },
            { shortcode: ":trophy:", char: "🏆", keywords: "win first prize" },
            { shortcode: ":medal:", char: "🏅", keywords: "award win" },
            { shortcode: ":balloon:", char: "🎈", keywords: "party celebrate" },
            { shortcode: ":gift:", char: "🎁", keywords: "present birthday" },
            { shortcode: ":bell:", char: "🔔", keywords: "notify alert" }
        ]
    },
    {
        title: "Food",
        emoji: [
            { shortcode: ":coffee:", char: "☕", keywords: "caffeine morning break" },
            { shortcode: ":tea:", char: "🍵", keywords: "drink break" },
            { shortcode: ":beer:", char: "🍺", keywords: "drink pub friday" },
            { shortcode: ":beers:", char: "🍻", keywords: "cheers celebrate" },
            { shortcode: ":wine_glass:", char: "🍷", keywords: "drink" },
            { shortcode: ":cake:", char: "🍰", keywords: "birthday sweet" },
            { shortcode: ":birthday:", char: "🎂", keywords: "birthday cake" },
            { shortcode: ":pizza:", char: "🍕", keywords: "food lunch" },
            { shortcode: ":hamburger:", char: "🍔", keywords: "food lunch" },
            { shortcode: ":fries:", char: "🍟", keywords: "food chips" },
            { shortcode: ":doughnut:", char: "🍩", keywords: "sweet donut" },
            { shortcode: ":cookie:", char: "🍪", keywords: "sweet biscuit" },
            { shortcode: ":popcorn:", char: "🍿", keywords: "watching drama" },
            { shortcode: ":apple:", char: "🍎", keywords: "fruit" },
            { shortcode: ":banana:", char: "🍌", keywords: "fruit" },
            { shortcode: ":avocado:", char: "🥑", keywords: "food green" },
            { shortcode: ":hot_pepper:", char: "🌶️", keywords: "spicy hot" },
            { shortcode: ":salt:", char: "🧂", keywords: "salty" }
        ]
    },
    {
        title: "Nature",
        emoji: [
            { shortcode: ":dog:", char: "🐶", keywords: "puppy pet" },
            { shortcode: ":cat:", char: "🐱", keywords: "kitten pet" },
            { shortcode: ":fox:", char: "🦊", keywords: "animal" },
            { shortcode: ":bear:", char: "🐻", keywords: "animal" },
            { shortcode: ":panda_face:", char: "🐼", keywords: "animal" },
            { shortcode: ":penguin:", char: "🐧", keywords: "animal linux" },
            { shortcode: ":unicorn:", char: "🦄", keywords: "magic rare" },
            { shortcode: ":whale:", char: "🐳", keywords: "docker sea" },
            { shortcode: ":octopus:", char: "🐙", keywords: "sea git" },
            { shortcode: ":snake:", char: "🐍", keywords: "python animal" },
            { shortcode: ":bee:", char: "🐝", keywords: "busy insect" },
            { shortcode: ":turtle:", char: "🐢", keywords: "slow animal" },
            { shortcode: ":seedling:", char: "🌱", keywords: "new growth start" },
            { shortcode: ":four_leaf_clover:", char: "🍀", keywords: "luck" },
            { shortcode: ":sunny:", char: "☀️", keywords: "weather sun" },
            { shortcode: ":cloud:", char: "☁️", keywords: "weather" },
            { shortcode: ":rainbow:", char: "🌈", keywords: "colour pride" },
            { shortcode: ":snowflake:", char: "❄️", keywords: "cold winter freeze" },
            { shortcode: ":ocean:", char: "🌊", keywords: "sea wave" },
            { shortcode: ":earth_africa:", char: "🌍", keywords: "world planet" },
            { shortcode: ":crescent_moon:", char: "🌙", keywords: "night late moon" },
            { shortcode: ":mountain:", char: "⛰️", keywords: "climb hard" }
        ]
    },
    {
        title: "Travel",
        emoji: [
            { shortcode: ":airplane:", char: "✈️", keywords: "flight travel away" },
            { shortcode: ":red_car:", char: "🚗", keywords: "drive travel car" },
            { shortcode: ":train:", char: "🚋", keywords: "travel commute" },
            { shortcode: ":bike:", char: "🚲", keywords: "cycle travel" },
            { shortcode: ":house:", char: "🏠", keywords: "home remote" },
            { shortcode: ":office:", char: "🏢", keywords: "work building" },
            { shortcode: ":hospital:", char: "🏥", keywords: "ill doctor" },
            { shortcode: ":beach_umbrella:", char: "⛱️", keywords: "holiday leave" },
            { shortcode: ":soccer:", char: "⚽", keywords: "football sport" },
            { shortcode: ":basketball:", char: "🏀", keywords: "sport" },
            { shortcode: ":dart:", char: "🎯", keywords: "target goal aim" },
            { shortcode: ":video_game:", char: "🎮", keywords: "play game" },
            { shortcode: ":musical_note:", char: "🎵", keywords: "music" },
            { shortcode: ":clapper:", char: "🎬", keywords: "film video demo" }
        ]
    }
];

/** Every emoji in the table, flat — what a search runs over. */
export const ALL_EMOJI: Emoji[] = EMOJI_SECTIONS.flatMap((section) => section.emoji);

const BY_SHORTCODE = new Map(ALL_EMOJI.map((emoji) => [emoji.shortcode, emoji]));

/**
 * The character for a shortcode, when this table knows it.
 *
 * Tolerant about the colons, because RocketChat is not consistent about them either: reactions come
 * back as `:thumbsup:` and custom emoji sometimes without.
 */
export function emojiFor(shortcode: string): Emoji | undefined {
    const trimmed = shortcode.trim();
    const listed = BY_SHORTCODE.get(trimmed) ?? BY_SHORTCODE.get(`:${trimmed.replace(/^:|:$/g, "")}:`);
    if (listed) {
        return listed;
    }
    // Somebody else's client can react with any of the several thousand; the document dialect's table
    // is RocketChat's own list (`@note/editor-model`'s `emoji.ts`), so it draws those too.
    const known = emojiNamed(trimmed);
    return known ? { shortcode: `:${known.name}:`, char: known.char } : undefined;
}

/**
 * Whether this machine can actually **draw** a given emoji.
 *
 * The reason the first version of the reaction mark used Lucide line drawings instead of characters,
 * and the reason that answer was not simply wrong: a system with no emoji font renders them as empty
 * boxes, and a reaction bar of empty boxes says three people felt *something* about this message. It
 * is not hypothetical — the machine this was written on has twenty-two fonts and not one of them is
 * an emoji font.
 *
 * **Asked per emoji, because coverage is per emoji.** The first version of this asked once, with one
 * face as the probe, and got the wrong answer on that very machine: DejaVu draws `😀` and has nothing
 * for `👍`, so the question "can this system do emoji" has no single answer. Each glyph is painted
 * alone on a canvas and compared, pixel for pixel, against a codepoint that is permanently unassigned
 * and therefore always the empty box. Identical means this glyph *is* the box.
 *
 * Cached by character: the answer cannot change while the page is open, and a transcript of hundreds
 * of messages asks about the same handful of reactions over and over.
 */
const known = new Map<string, boolean>();
let tofu: string | undefined;
let brush: CanvasRenderingContext2D | null | undefined;

/**
 * Whether this browser draws the character as an emoji rather than as a missing-glyph box, remembered
 * per character.
 */
export function canDrawEmoji(char: string): boolean {
    const remembered = known.get(char);
    if (remembered !== undefined) {
        return remembered;
    }
    tofu ??= paints("\u{10FFFD}");
    const painted = paints(char);
    // An empty answer is a browser that would not give up a canvas — an old privacy extension, a
    // locked-down build. It falls back to the drawings and the names, which lose nothing but the faces.
    const drawable = painted !== "" && painted !== tofu;
    known.set(char, drawable);
    return drawable;
}

/** One glyph, painted alone, as a string of pixels. One canvas for all of them. */
function paints(glyph: string): string {
    try {
        if (brush === undefined) {
            const canvas = document.createElement("canvas");
            canvas.width = 24;
            canvas.height = 24;
            brush = canvas.getContext("2d", { willReadFrequently: true });
            if (brush) {
                brush.font = "18px sans-serif";
                brush.textBaseline = "top";
            }
        }
        if (!brush) {
            return "";
        }
        brush.clearRect(0, 0, 24, 24);
        brush.fillText(glyph, 0, 0);
        return [...brush.getImageData(0, 0, 24, 24).data].join(",");
    } catch {
        brush = null;
        return "";
    }
}

/**
 * The sections, filtered by what somebody typed.
 *
 * Matched against the name **and** the keywords, so "yes" finds the tick and "ship" finds the rocket —
 * a picker that only matches names is one where you have to know the name, which is the thing a
 * picker exists to save you from. Empty sections are dropped rather than left as headings with
 * nothing under them.
 */
export function searchEmoji(query: string): EmojiSection[] {
    const needle = query.trim().toLowerCase().replace(/:/g, "");
    if (!needle) {
        return EMOJI_SECTIONS;
    }
    return EMOJI_SECTIONS.map((section) => ({
        title: section.title,
        emoji: section.emoji.filter(
            (emoji) => emoji.shortcode.includes(needle) || (emoji.keywords ?? "").includes(needle)
        )
    })).filter((section) => section.emoji.length > 0);
}
