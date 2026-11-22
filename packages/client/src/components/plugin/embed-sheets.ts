/**
 * The two stylesheets adopted into every embed's shadow root: a snapshot of the shell's own CSS, and
 * the rules for the chrome the shell draws around an embedded container. Declarative bulk, kept apart
 * from the code that mounts embeds (`embed.ts`).
 */

/**
 * The shell's own compiled CSS, as something a shadow root can adopt.
 *
 * Taken from the document rather than imported, so it is whatever is actually on screen — Tailwind's
 * output is generated from the whole app at build time and there is no module to import that is
 * guaranteed to be the same bytes. Snapshotted once: adopting is by reference, so every embed on the
 * page shares this one object. A stylesheet edit during development therefore reaches an already
 * mounted embed on the next reload rather than on the next hot update, which is the price of not
 * shipping the shell's CSS twice.
 *
 * `:root` rules inside this snapshot match nothing here — a shadow root is not the document element —
 * and that is exactly right: the design tokens live on `:root` in the document and cross the boundary
 * by inheritance, so the utilities that read them resolve to the values the shell is using.
 */
let shellSheet: CSSStyleSheet | undefined;

/** {@link shellSheet}, taken on first use. */
export function shellStylesheet(): CSSStyleSheet {
    if (shellSheet) {
        return shellSheet;
    }
    const rules: string[] = [];
    for (const source of document.styleSheets) {
        try {
            for (const rule of source.cssRules) {
                rules.push(rule.cssText);
            }
        } catch {
            // A cross-origin sheet refuses to open its rules. Nothing of ours is one, and a third
            // party's stylesheet is not something to copy into a container's root anyway.
        }
    }
    shellSheet = new CSSStyleSheet();
    shellSheet.replaceSync(rules.join("\n"));
    return shellSheet;
}

/**
 * The chrome around an embedded container, as a constructed stylesheet.
 *
 * An embed is mounted inside the *embedding* plugin's shadow root, where the shell's Tailwind output
 * does not reach — it is in the document, and a shadow root is not. So the chrome gets its own few
 * rules, written against the design tokens, which *do* cross the boundary by inheritance.
 *
 * The shell's sheet is adopted alongside it, *after* this one so that these rules win — but only into
 * this root, which holds nothing but the platform's own components: the caption, the placeholders,
 * and a core view like the agent's chat. A plugin is mounted one boundary further down by
 * `ContainerHost`, with its own sheets, and adopted styles do not cross into a nested root — so the
 * embedder still cannot style what it embeds, and a plugin still never sees a class of ours. Without
 * it a chat quoted in a document rendered as unstyled text: it is the shell's own component, and it
 * was the one thing here that had been left without the shell's stylesheet.
 */
export const embedSheet = new CSSStyleSheet();
embedSheet.replaceSync(`
    :host { display: block; }
    .note-embedded-root, .note-embedded { block-size: 100%; min-inline-size: 0; }

    /*
     * The caption is part of the card's height, not extra height on top of it.
     *
     * Where the host gives the embed a box of its own — a drawing's canvas, a pane — the container
     * inside used to be told "100% of the card" *below* a caption strip, so the card was always taller
     * than its box by exactly the height of that strip, and the whole thing scrolled by the same
     * amount. A column with the body as the flexible part is the same layout without the arithmetic.
     */
    .note-embedded { display: flex; flex-direction: column; min-block-size: 0; }
    .note-embedded > [data-slot="container-host"] { flex: 1 1 auto; min-block-size: 0; }

    /*
     * A reference: the container as a badge inside a sentence (§7.1). Sized in \`em\` throughout so it
     * rides the text it sits in rather than a fixed size chosen against one font — and \`inline-flex\`
     * on the host too, because the badge is a word in a line, not a block that happens to be short.
     */
    :host(.note-reference-host) { display: inline; }
    .note-reference {
        display: inline-flex;
        align-items: center;
        gap: 0.3em;
        max-inline-size: 22em;
        padding: 0.05em 0.45em 0.1em 0.35em;
        border: 1px solid var(--border);
        border-radius: 0.5em;
        background: var(--muted);
        color: var(--foreground);
        font: inherit;
        font-size: 0.9em;
        line-height: 1.5;
        vertical-align: baseline;
        cursor: pointer;
    }
    .note-reference:hover { background: var(--accent); color: var(--accent-foreground); }
    .note-reference:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
    .note-reference-icon { inline-size: 0.9em; block-size: 0.9em; flex: none; color: var(--muted-foreground); }
    .note-reference-title { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .note-reference-denied { color: var(--muted-foreground); cursor: default; }
    .note-embedded-message {
        margin: 0;
        padding: 0.75rem 1rem;
        color: var(--muted-foreground);
        font-size: 0.875rem;
    }

    /*
     * The caption on a referenced embed. It sits *inside* the card the host drew, as its top strip,
     * so the border already on screen is the caption's border too and the embed does not grow a
     * second outline. Contained types never get here — see \`EmbeddedContainer\`.
     */
    .note-embedded-head {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        inline-size: 100%;
        padding: 0.375rem 0.625rem;
        border: 0;
        border-block-end: 1px solid var(--border);
        background: var(--muted);
        color: var(--muted-foreground);
        font: inherit;
        font-size: 0.8125rem;
        line-height: 1.4;
        text-align: start;
        cursor: pointer;
        transition: padding-inline-end 140ms ease;
    }
    .note-embedded-head:hover { color: var(--foreground); }
    .note-embedded-head:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }

    /*
     * The strip gets out of the way of the host's own ⋯ button.
     *
     * The editor draws that button over the card's top right corner — outside this shadow root, so
     * nothing in here can lay out around it — and it appeared *on top of* the caption, over the tail
     * of the title in a narrow pane and over the location in a wide one. The width it needs is given
     * back only while it is on screen, so a caption nobody is pointing at still gets the whole strip,
     * and the text slides rather than jumping: the button fades in over 120ms and this is the same
     * gesture from the other side.
     *
     * **Whether it is on screen is the editor's answer, read rather than reconstructed.** This asked
     * \`:host(:hover)\` once, which is the nearest thing a shadow root can say about the world outside
     * it and is not the same question: the button is a sibling of this host, so pointing *at* the ⋯
     * takes the pointer off the card and the strip took its room back underneath a button that was
     * still there. \`--cm-note-embed-menu-shown\` is 1 exactly while the button is up, set on the
     * wrapper by \`editor-document/src/style.css\` and inherited through the boundary the way the
     * measured extents are — so the room and the button cannot disagree about anything, including the
     * states neither file has thought of yet.
     *
     * Multiplied rather than switched on, because a custom property cannot carry a selector: 0 leaves
     * the padding the base rule sets, 1 adds the button's square and the air around it.
     *
     * And only where there **is** a button: \`data-note-embed-menu\` is set by the widget that appends
     * one, so an embed in rendered markdown — a chat message, a mail, an export — keeps the whole
     * strip. Without that condition every one of those slid its caption aside on hover to make room
     * for a control that does not exist there, which is an animation announcing nothing.
     */
    :host([data-note-embed-menu]) .note-embedded-head {
        padding-inline-end: calc(0.625rem + var(--cm-note-embed-menu-shown, 0) * 1.875rem);
    }

    @media (prefers-reduced-motion: reduce) {
        .note-embedded-head { transition: none; }
    }

    .note-embedded-icon { inline-size: 0.875rem; block-size: 0.875rem; flex: none; }

    /*
     * The caption is one line and stays one line. A wrapped three-line header above a one-line quote
     * reads as the embed's content rather than its label, so everything here is \`nowrap\` and the two
     * flexible parts ellipsize instead — \`min-inline-size: 0\` because a flex item's floor is its
     * content width, and without it the title pushes the location out of the strip rather than
     * shortening.
     */
    .note-embedded-title {
        min-inline-size: 0;
        color: var(--foreground);
        font-weight: 500;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .note-embedded-type {
        flex: none;
        padding: 0.0625rem 0.375rem;
        border-radius: 9999px;
        background: var(--background);
        font-size: 0.6875rem;
        text-transform: lowercase;
    }
    /*
     * The location gives up its space first. Which of the two matters more depends on the reader, but
     * the title is what identifies the container and the path only tells them apart — so when the card
     * is a table cell wide, the title is the half worth keeping.
     */
    .note-embedded-where {
        min-inline-size: 0;
        margin-inline-start: auto;
        padding-inline-start: 0.5rem;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        opacity: 0.75;
    }
`);
