/**
 * The keyboard read off the viewport (`state/keyboard.ts` says why it has to be): apart from the state
 * so it can be tested without a shell around it.
 */

/** How much shorter than its tallest the viewport must be for a keyboard; above an address bar's 56px. */
const SHORTER_BY = 120;

export interface ViewportReading {
    /** The visual viewport's size in CSS pixels at a scale of 1, so a pinch-zoom does not read as a keyboard. */
    width: number;
    height: number;
    /** Whether the focused element takes typed text. */
    editing: boolean;
}

/**
 * The decision, fed one reading at a time: the tallest height seen at the current width is the
 * viewport with no keyboard. A new width — the phone turned — starts that over.
 */
export function keyboardTracker(): (reading: ViewportReading) => { open: boolean; covered: number } {
    let width = -1;
    let tallest = 0;
    return (reading) => {
        if (Math.round(reading.width) !== width) {
            width = Math.round(reading.width);
            tallest = reading.height;
        }
        tallest = Math.max(tallest, reading.height);
        const covered = tallest - reading.height;
        return { open: reading.editing && covered > SHORTER_BY, covered };
    };
}
