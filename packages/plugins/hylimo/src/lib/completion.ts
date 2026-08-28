import { autocompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { serverCompletionSource } from "@codemirror/lsp-client";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * The completion menu, dressed as part of this product.
 *
 * ### Why a theme and not a stylesheet
 *
 * Every rule the menu comes with lives in `@codemirror/autocomplete`'s **base theme** — selectors
 * four classes deep like `.ͼ1 .cm-tooltip.cm-tooltip-autocomplete > ul > li`, injected into this
 * shadow root as a `<style>` element. A shadow root's *adopted* sheets are ordered before its own,
 * so a rule in `style.css` loses every tie and would have to out-specify the base theme selector by
 * selector. `EditorView.theme` is the mechanism that exists for this: themes are mounted after base
 * themes by construction. The document editor's slash menu is styled the same way and for the same
 * reason (`editor-document/src/editor/slash.ts`).
 *
 * Left unstyled it is not merely plain: the base theme hard-codes `#1177cc` for the selected row and
 * `#f5f5f5` on `#bbb` for the documentation panel, so on a dark diagram the help text is a white
 * card with grey borders in the middle of the page.
 */
const menuTheme = EditorView.theme({
    ".cm-tooltip.cm-tooltip-autocomplete": {
        border: "1px solid var(--border, #d4d4d8)",
        borderRadius: "calc(var(--radius, 0.625rem) - 2px)",
        background: "var(--popover, var(--background, #fff))",
        color: "var(--popover-foreground, var(--foreground, inherit))",
        boxShadow: "0 10px 24px -8px rgb(0 0 0 / 25%)",
        // **No `overflow: hidden`**, however much the rounded corners would like it. The
        // documentation panel is a *child* of this element, placed at `left: 100%` — outside its box
        // by construction — so clipping the corners clips the entire panel away. It was in the DOM at
        // its full size the whole time, which is why it read as "there is no second panel" rather
        // than as a style bug. The list's own padding keeps the rows off the corners instead.

        "& > ul": {
            // Monospace, unlike the slash menu's: these are identifiers, and they are about to be
            // typed into code that is already in this font.
            fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
            fontSize: "0.8125rem",
            maxHeight: "16rem",
            padding: "0.25rem"
        },

        "& > ul > li": {
            display: "flex",
            alignItems: "center",
            gap: "0.4rem",
            padding: "0.2rem 0.4rem",
            borderRadius: "calc(var(--radius, 0.625rem) - 4px)",
            lineHeight: 1.5
        },

        // `[aria-selected]` rather than `:hover`: this is a keyboard menu that also takes the mouse,
        // and CodeMirror moves the selection on pointer move, so the two can never disagree.
        "& > ul > li[aria-selected]": {
            background: "var(--accent, #e4e4e7)",
            color: "var(--accent-foreground, inherit)"
        },

        "& .cm-completionLabel": {
            flex: "1 1 auto",
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap"
        },

        // The part of the label that matched what has been typed. The base theme only bolds it.
        "& .cm-completionMatchedText": {
            textDecoration: "none",
            fontWeight: 650,
            color: "var(--brand, inherit)"
        },

        "& .cm-completionDetail": {
            flex: "none",
            color: "var(--muted-foreground, #71717a)",
            fontStyle: "normal",
            fontSize: "0.75rem"
        },

        "& .cm-completionIcon": {
            width: "1.1em",
            opacity: 0.65,
            textAlign: "center",
            paddingRight: 0
        }
    },

    /**
     * The documentation beside the menu, which is where most of HyLiMo's help actually is — every
     * function in the standard library documents its parameters and shows a snippet.
     */
    ".cm-tooltip.cm-completionInfo": {
        border: "1px solid var(--border, #d4d4d8)",
        borderRadius: "calc(var(--radius, 0.625rem) - 2px)",
        background: "var(--popover, var(--background, #fff))",
        color: "var(--popover-foreground, var(--foreground, inherit))",
        boxShadow: "0 10px 24px -8px rgb(0 0 0 / 25%)",
        padding: "0.5rem 0.75rem",
        // Not the width: CodeMirror writes `max-width` into this element's `style` attribute as it
        // places it, capped at its own 400px, and an inline declaration beats any rule here. The
        // height is nobody's, and a standard-library function's documentation runs to a page and a
        // half — unbounded, `canvas` measured 1467px and covered the window from top to bottom.
        maxHeight: "20rem",
        overflowY: "auto",
        // The base theme's `pre-line` is for documentation that arrives as plain text. This is
        // rendered Markdown, where the newlines between the tags are not content.
        whiteSpace: "normal",
        fontFamily: "inherit",
        fontSize: "0.8125rem",
        lineHeight: 1.5,

        "& code": {
            fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
            fontSize: "0.95em"
        },
        "& p": { margin: "0.35rem 0" },
        // `listStyle` because the shell's preflight takes the markers off every list in the product.
        "& ul": { margin: "0.35rem 0", paddingLeft: "1.1rem", listStyle: "disc" },
        "& strong": { fontWeight: 650 }
    },

    /** The same treatment for the panel a diagnostic is shown in, which has the same hard-coded white. */
    ".cm-tooltip.cm-tooltip-lint": {
        border: "1px solid var(--border, #d4d4d8)",
        borderRadius: "calc(var(--radius, 0.625rem) - 2px)",
        background: "var(--popover, var(--background, #fff))",
        color: "var(--popover-foreground, var(--foreground, inherit))",
        boxShadow: "0 10px 24px -8px rgb(0 0 0 / 25%)",

        "& .cm-diagnostic": {
            border: "none",
            padding: "0.35rem 0.6rem",
            fontFamily: "inherit",
            fontSize: "0.8125rem"
        },
        "& .cm-diagnostic-error": {
            borderLeft: "3px solid var(--destructive, #d11)"
        }
    }
});

/**
 * The server's completions, with the dot that is not being typed taken off the front of them.
 *
 * Two things about HyLiMo's items need answering here, and both come from the same field. Every item
 * carries `filterText: ".toString"` — dotted, because the same list serves `person.toS`, where the
 * range being replaced *starts at the dot* — and `@codemirror/lsp-client` uses `filterText` as the
 * option's `label`, which is the string CodeMirror filters on.
 *
 * **The dot broke completion on the first letter, and Ctrl-Space with it.** CodeMirror's fuzzy
 * matcher has one special case: "for single-character queries, only match when they occur right at
 * the start" (`FuzzyMatcher.match`). A query of `c` against `.class` does not start there, so every
 * one of the ninety-odd options the server had just returned was filtered out and no menu opened —
 * and it looked like the menu needing two letters, because two characters take the general path and
 * match anywhere. Pressing Ctrl-Space made no difference for the same reason: the request was sent,
 * answered, and thrown away by the filter.
 *
 * So the dot comes off unless it is *there* — the replaced range starts with one exactly when the
 * completion is a member access, which is the case the prefix was for. Insertion is unaffected: the
 * client sets `apply` to the server's own text whenever it differs from the label, and this puts the
 * original label back as `apply` in the one case where it did not.
 *
 * **`detail` repeats the label.** HyLiMo sets it to the same string for every item, so the menu read
 * `classclass`, once for the name and once for the column that exists to say something *else* about
 * it. Dropped here rather than restyled away, because the two are separate elements and no
 * stylesheet can compare them.
 */
export function readable(options: readonly Completion[], member: boolean): Completion[] {
    return options.map((option) => {
        const strip = !member && option.label.startsWith(".");
        const label = strip ? option.label.slice(1) : option.label;
        return {
            ...option,
            label,
            // `apply` is already the server's text wherever that differed from the label; where it
            // did not, the label *was* the text, and the text still has its dot.
            apply: strip ? (option.apply ?? option.label) : option.apply,
            // What the row shows is `displayLabel`, and that is what the detail repeats.
            detail: option.detail === (option.displayLabel ?? label) ? undefined : option.detail
        };
    });
}

const source: CompletionSource = async (context) => {
    const result = await serverCompletionSource(context);
    if (result === null) {
        return null;
    }
    // The replaced range starts with a dot exactly when this is a member access.
    return { ...result, options: readable(result.options, context.state.sliceDoc(result.from, result.from + 1) === ".") };
};

/**
 * Completion for the source editor.
 *
 * `override` because the language server is the only source there is: SyncScript has no keywords to
 * complete from a word list, and the server's answer is computed by *running* the program up to the
 * cursor, so it knows what is in scope in a way nothing local could.
 */
export function completion(): Extension {
    return [autocompletion({ override: [source] }), menuTheme];
}
