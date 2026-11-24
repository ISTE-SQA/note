/**
 * The emoji table, for a picker drawn outside an editor — the phone's keyboard panel. A subpath of its
 * own so that the shell loads its few hundred kilobytes only when somebody opens that panel.
 */
export { emojiNamed, pickerEmoji, searchEmoji, type Emoji } from "@note/editor-model";
export { emojiUse } from "./emoji-usage.js";
