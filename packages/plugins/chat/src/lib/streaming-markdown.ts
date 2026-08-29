/**
 * What is safe to render of an answer that is still being written.
 *
 * Markdown is parsed from a finished string everywhere else in the product. An agent's answer is not
 * one: it is re-parsed and re-rendered on every token, so each construct is rendered in every state
 * it passes through on the way to being written — and one of those states can *mean something else*.
 *
 * `!embed[019ff…]{mode=link}` is the case that bites. Halfway through it is `!embed[019ff…]`, which is
 * not a half-written embed to the parser but a complete one with no options, and an embed with no
 * options is `mode=embed`: the whole container, drawn full width. So a sentence that ends in a
 * reference to a workflow mounted that workflow's canvas in the middle of the answer for as long as it
 * took the next token to arrive. `EmbedHost` redraws when the mode changes, so it corrects itself —
 * but correcting itself means mounting a container view and unmounting it a moment later, which the
 * reader sees as a card that flashes up and vanishes.
 *
 * So the tail is held back until it is finished. One token later at worst, and nothing else about the
 * answer waits: the text before it is rendered as it arrives.
 */

/**
 * An embed at the very end, in any state on the way to being one: `!embed`, `!embed[019ff…`,
 * `!embed[019ff…]`, `!embed[019ff…]{mode=li`.
 *
 * A finished `…}` does not match — the closing brace is in none of the branches — so a reference that
 * has arrived renders immediately, whether the answer goes on afterwards or ends there.
 */
const halfWritten = /!embed(?:\[[0-9a-fA-F-]{0,36}(?:](?:\{[^}\n]*)?)?)?$/;

/** The answer so far, minus a construct whose meaning is not settled yet. */
export function asFarAsItIsWritten(text: string): string {
    return text.replace(halfWritten, "");
}
