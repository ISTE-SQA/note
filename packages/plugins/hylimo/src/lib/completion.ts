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
        overflow: "hidden",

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
        maxWidth: "22rem",
        fontFamily: "inherit",
        fontSize: "0.8125rem",
        lineHeight: 1.5,

        "& code": {
            fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
            fontSize: "0.95em"
        },
        "& p": { margin: "0.35rem 0" },
        "& ul": { margin: "0.35rem 0", paddingLeft: "1.1rem" },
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
 * The server's completions, minus the detail that repeats the label.
 *
 * HyLiMo answers with `detail` set to the same string as `label` for every item — so the menu read
 * `classclass`, `actoractor`, once for the name and once for the column that exists to say something
 * *else* about it. Dropped here rather than restyled away, because the two are separate elements and
 * no stylesheet can compare them.
 */
const source: CompletionSource = async (context) => {
    const result = await serverCompletionSource(context);
    if (result === null) {
        return null;
    }
    return {
        ...result,
        options: result.options.map((option: Completion) =>
            // `label` is the server's `filterText` (`.class`, prefixed so a member completes after a
            // dot); what the row shows is `displayLabel`, and that is what the detail repeats.
            option.detail === (option.displayLabel ?? option.label) ? { ...option, detail: undefined } : option
        )
    };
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
