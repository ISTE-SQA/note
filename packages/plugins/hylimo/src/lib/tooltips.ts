import { EditorView } from "@codemirror/view";

/**
 * The card every CodeMirror tooltip is drawn on, and the diagnostic inside one.
 *
 * ### Why any of this is needed
 *
 * `@codemirror/view` paints `.cm-tooltip` with `#f5f5f5` and a `#bbb` border under `&light`, and with
 * `#333338` under `&dark` — and **`&dark` is CodeMirror's own theme flag**, not the page's. This
 * editor has no CodeMirror theme of its own; it takes its colours from the shell's custom properties,
 * which are already the right ones for whichever theme is on. So the light branch always won, and a
 * diagnostic on a dark diagram was white text on an all-but-white card: the message was there and
 * unreadable, which is the same failure the completion menu had (`lib/completion.ts`).
 *
 * ### Why the selectors look over-qualified
 *
 * `&light .cm-tooltip` is *two* classes on the editor element plus one on the tooltip, so a plain
 * `.cm-tooltip` in a theme — one class on the editor, one on the tooltip — loses the cascade to it
 * and does nothing. `&.cm-editor` puts the count back: the rules below tie with the base theme's and
 * win on order, which is what a theme is for. This is the same trap as everything else in a shadow
 * root here, one level further in.
 *
 * ### Why the lint rules are not on the tooltip
 *
 * `.cm-tooltip-lint` is the `<ul>` **inside** the card rather than the card itself
 * (`@codemirror/lint` builds `elt("ul", {class: "cm-tooltip-lint"}, …)`), so a rule written as
 * `.cm-tooltip.cm-tooltip-lint` — both classes on one element — matches nothing at all. It read as
 * "the diagnostic is still unstyled" and was really "that selector has never had a subject".
 */
export const tooltipTheme = EditorView.theme({
    "&.cm-editor .cm-tooltip": {
        border: "1px solid var(--border, #d4d4d8)",
        borderRadius: "calc(var(--radius, 0.625rem) - 2px)",
        background: "var(--popover, var(--background, #fff))",
        color: "var(--popover-foreground, var(--foreground, inherit))",
        boxShadow: "0 10px 24px -8px rgb(0 0 0 / 25%)",
        fontFamily: "inherit",
        fontSize: "0.8125rem",
        lineHeight: 1.5
    },

    "&.cm-editor .cm-tooltip-section:not(:first-child)": {
        borderTop: "1px solid var(--border, #d4d4d8)"
    },

    // The little triangle, which the base theme fills with the same two hard-coded greys.
    "&.cm-editor .cm-tooltip-above .cm-tooltip-arrow:before": { borderTopColor: "var(--border, #d4d4d8)" },
    "&.cm-editor .cm-tooltip-above .cm-tooltip-arrow:after": {
        borderTopColor: "var(--popover, var(--background, #fff))"
    },
    "&.cm-editor .cm-tooltip-below .cm-tooltip-arrow:before": { borderBottomColor: "var(--border, #d4d4d8)" },
    "&.cm-editor .cm-tooltip-below .cm-tooltip-arrow:after": {
        borderBottomColor: "var(--popover, var(--background, #fff))"
    },

    /**
     * A diagnostic: the severity as a bar down its left edge, in the product's own colours, and the
     * message in the product's own type. HyLiMo's are long — a parse error names what it expected —
     * so the card is bounded and wraps rather than running off the side of the pane.
     */
    "&.cm-editor .cm-tooltip-lint": {
        margin: 0,
        padding: 0,
        // The severity bar runs down the left edge of a card with rounded corners, and a square bar
        // against a round corner is the corner looking broken. The list is what clips it.
        borderRadius: "inherit",
        maxWidth: "26rem",
        maxHeight: "16rem",
        overflowY: "auto",
        listStyle: "none"
    },

    "&.cm-editor .cm-diagnostic": {
        margin: 0,
        padding: "0.4rem 0.6rem",
        borderLeft: "3px solid transparent",
        whiteSpace: "pre-wrap"
    },

    "&.cm-editor .cm-diagnostic-error": { borderLeftColor: "var(--destructive, #d11)" },
    "&.cm-editor .cm-diagnostic-warning": { borderLeftColor: "var(--note-label-orange, orange)" },
    "&.cm-editor .cm-diagnostic-info": { borderLeftColor: "var(--muted-foreground, #999)" },
    "&.cm-editor .cm-diagnostic-hint": { borderLeftColor: "var(--brand, #66d)" },

    "&.cm-editor .cm-diagnosticSource": {
        fontSize: "0.75rem",
        color: "var(--muted-foreground, #71717a)",
        opacity: 1
    },

    // A fix a server offers. The base theme's is `#444` with white text, which is a button from
    // another product.
    "&.cm-editor .cm-diagnosticAction": {
        font: "inherit",
        fontSize: "0.75rem",
        border: "1px solid var(--border, #d4d4d8)",
        borderRadius: "calc(var(--radius, 0.625rem) - 4px)",
        padding: "0.1rem 0.4rem",
        marginLeft: "0.5rem",
        background: "var(--accent, #f4f4f5)",
        color: "var(--accent-foreground, inherit)",
        cursor: "pointer"
    }
});
