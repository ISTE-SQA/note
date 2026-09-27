/**
 * The part of a reply that is the conversation, folded away.
 *
 * Every mail client quotes what it answers, at the bottom, in full — so the third message of a thread
 * carries the second inside it, which carries the first. A reading pane that draws all of it draws the
 * same exchange `n(n+1)/2` times, and the two lines somebody actually wrote sit on top of a page and a
 * half of what the reader has already read immediately above, in the thread (ADR 0027). The words are
 * not wrong, they are simply already on screen.
 *
 * So the trail is hidden and a control is left where it starts, which is what every mail client does.
 * Hidden rather than dropped: a quote is sometimes the only copy of a message this mailbox never
 * received — a reply to a mail sent from a phone, a thread somebody was added to halfway through — and
 * a client that deletes it is a client that loses mail.
 *
 * **Two render paths, because a mail has two** (`MailBody.vue`). A mail with HTML is drawn as the
 * sender's own document in a frame, and its quote is markup: a `blockquote`, or one of the wrappers
 * the big clients wrap theirs in. A plain-text mail is drawn from the markdown the service converted
 * it into, and its quote is lines behind `>`. {@link foldQuotedHtml} does the first, {@link splitQuoted}
 * the second, and they agree about what a quote is: a marker, everything after it, and the attribution
 * line above it.
 *
 * ## What is *not* folded
 *
 * A message that is nothing but quotes — a bare forward, "see below" — keeps all of it. Folding there
 * is a mail that renders as one button, which is the same judgement `previewOf` makes when it falls
 * back to quoted lines rather than showing an empty row.
 */

/**
 * The wrappers the major clients put their quoted trail in — a shortcut, and not the mechanism.
 *
 * Each of these is a client saying, in its own markup, "the conversation starts here", which is better
 * evidence than anything inferred from a `blockquote` — that is also how somebody quotes a paragraph of
 * a book. But a list of other people's class names is a list that rots, so **nothing here is load
 * bearing**: `test/quoted.test.ts` folds each client's shape a second time with these selectors
 * stripped out of the fixture, and the general rules — the attribution line, the header block, the
 * trailing quote — have to carry it on their own. They did not, at first, and this list was what hid
 * that (see {@link isAttribution}).
 *
 * What they buy is precision where they are present: a marker names the *start* of the trail, so the
 * attribution above a quote is folded with it rather than left standing over the button.
 * `id^=` for the two Outlook writes as an id with a suffix on it when a message is edited and re-sent.
 *
 * `#appendonsend` is deliberately **not** in the list. It is the empty marker Outlook leaves where its
 * own text ends, and it leaves one in a mail that quotes nothing at all — so as a marker of its own it
 * would fold a signature away. {@link furnitureBefore} picks it up instead, which takes it only when a
 * quote has already been found directly under it.
 */
const CLIENT_MARKERS = [
    "blockquote[type='cite']",
    ".gmail_quote",
    ".gmail_quote_container",
    ".moz-cite-prefix",
    ".protonmail_quote",
    ".yahoo_quoted",
    "[id^='yahoo_quoted']",
    "[id^='divRplyFwdMsg']",
    ".OutlookMessageHeader"
].join(",");

/**
 * The attribution line — the sentence a client writes above what it quotes — as three rules rather
 * than one expression.
 *
 * It was one regular expression, and the expression was wrong in two ways that the client-specific
 * selectors below hid: Gmail's line ends in a `<br>`, and German puts the name *after* the verb ("Am
 * 03.06.26 um 10:02 schrieb Bob:"), so three of the four shapes in front of it did not match and were
 * folded only because `.gmail_quote` and `.moz-cite-prefix` were found first. Written out, each rule
 * can be read and argued with on its own:
 *
 * - it **ends in a colon**, which is what keeps "wrote:" from matching prose about writing;
 * - it **opens with a date**, as a word in one of the languages this mailbox sees or as a bare number
 *   ("2026-06-03 10:02, Bob wrote:", which is what several clients emit);
 * - and it says somebody **wrote**, with or without their name between the verb and the colon.
 *
 * Or it is a separator, which is what Outlook and most corporate templates use instead of a sentence.
 */
const SEPARATOR =
    /^[-_=]{2,}\s*(?:original message|forwarded message|ursprüngliche nachricht|weitergeleitete nachricht|message d'origine|mensaje original|oorspronkelijk bericht)\s*[-_=]{2,}$/i;
const OPENER = /^(?:on|am|le|el|op|den|il|w dniu|dnia)\b|^\d/i;
/**
 * `\p{L}` and the `u` flag rather than `\b`, which is the whole reason this needs saying: `\b` is
 * defined against `\w`, which is ASCII, so `\bécrit\b` matches **nothing** — there is no word boundary
 * before a letter JavaScript does not think is a letter. "Le 3 juin 2026, Bob a écrit :" went unfolded
 * for exactly that, and so would every accented language in the list.
 */
const WROTE =
    /(?:^|[^\p{L}])(?:wrote|schrieb|schreef|écrit|escribió|escreveu|skrev|napisał|ha scritto|scrisse)(?![\p{L}])/iu;

/** Whether one line is an attribution. See {@link SEPARATOR}. */
function isAttribution(line: string): boolean {
    const text = line
        .trim()
        .replace(/^[>*_\s]+/, "")
        .trimEnd();
    return SEPARATOR.test(text) || (text.endsWith(":") && OPENER.test(text) && WROTE.test(text));
}

/** The header lines of a quoted original, which stand under an attribution separator or on their own. */
const QUOTED_HEADER = /^[ \t>]*(?:\*\*)?(?:from|to|cc|bcc|date|sent|subject|von|an|datum|betreff)(?:\*\*)?\s*:/i;

/** A markdown horizontal rule, which is what `compose.ts` draws between a message and what it quotes. */
const RULE = /^\s*(?:[-*_]\s*){3,}$/;

/** The cheap pre-test for {@link isAttribution}: no clone, no line rebuilding, no match. */
const MENTIONS_QUOTING = new RegExp(`${WROTE.source}|original message|forwarded message|nachricht|bericht`, "iu");

/** Whether an element's text says anything at all. Whitespace and a `<br>` say nothing. */
function hasWords(node: Node): boolean {
    return (node.textContent ?? "").trim().length > 0;
}

/**
 * The deepest element whose own text ends in an attribution line.
 *
 * Deepest, because the shallow ones match too — a `<div>` wrapping the whole mail contains the
 * attribution as surely as the `<p>` that is it — and folding from the shallow one would take the
 * reply with it. The walk goes in document order and keeps the last element that both matches and
 * contains no matching child, which is the one the sentence is actually written in.
 */
function attributionMarker(body: HTMLElement, until?: Element): Element | undefined {
    return deepest(body, endsWithAttribution, until);
}

/** Whether an element's text *ends* in an attribution, which is where a quote's introduction sits. */
function endsWithAttribution(element: Element): boolean {
    // The cheap half of the test first. Rebuilding an element's lines means cloning it, and this runs
    // over every element of a newsletter; `textContent` rejects all but a handful without allocating.
    if (!MENTIONS_QUOTING.test(element.textContent ?? "")) {
        return false;
    }
    const rows = lines(element).trimEnd().split("\n");
    return isAttribution(rows[rows.length - 1] ?? "");
}

/**
 * A block of the headers of a quoted original — `From:`, `Sent:`, `To:`, `Subject:` — which is what
 * Outlook and most corporate templates write where other clients write a sentence.
 *
 * This is the rule that makes the client list below redundancy rather than machinery. An Outlook reply
 * has **no `blockquote` anywhere in it**: the original is plain `<div>`s under a header block, so
 * without either this or `#divRplyFwdMsg` there is nothing structural to find. Three keys are required
 * and one of them must be `From:`, because two would match any mail that merely mentions a `Subject:`
 * — a bug report, an abuse complaint, a message about a message.
 */
function headerBlockMarker(body: HTMLElement, until?: Element): Element | undefined {
    return deepest(body, isHeaderBlock, until);
}

function isHeaderBlock(element: Element): boolean {
    const keys = new Set<string>();
    for (const row of lines(element).split("\n")) {
        const key = QUOTED_HEADER.exec(row)?.[0];
        if (key) {
            keys.add(
                key
                    .trim()
                    .replace(/[*>\s:]/g, "")
                    .toLowerCase()
            );
        }
    }
    return keys.size >= 3 && (keys.has("from") || keys.has("von"));
}

/** Whether some text is nothing but lines quoted with `>` (and blank ones), with at least one of them. */
function isTextQuote(text: string): boolean {
    const written = text.split("\n").filter((line) => line.trim().length > 0);
    return written.length > 0 && written.every(isQuote);
}

/**
 * A quote written as **text** inside the HTML: the `> ` lines a plain-text mail quotes with, closing
 * an element that has something of its own above them.
 *
 * This is what a server's plain-text-to-HTML conversion sends (Exchange's `<div class="PlainText">`):
 * no `blockquote`, no client marker, and the attribution — `> On 24. Sep 2026, at 11:05, Bob wrote:` —
 * quoted itself, so it is neither the element's last line nor a line of its own. It is the same tail
 * {@link splitQuoted} folds in a plain-text mail, and it is read the same way: from the end, so that
 * answers written between quoted lines stay open.
 */
function textQuoteMarker(body: HTMLElement): Element | undefined {
    return deepest(body, endsWithTextQuote);
}

function endsWithTextQuote(element: Element): boolean {
    if (!(element.textContent ?? "").includes(">")) {
        return false;
    }
    const rows = lines(element).split("\n");
    let index = rows.length;
    while (index > 0 && (rows[index - 1].trim() === "" || isQuote(rows[index - 1]))) {
        index -= 1;
    }
    return index > 0 && index < rows.length && rows.slice(index).some(isQuote);
}

/**
 * The deepest element a rule matches — the one the sentence or the block is actually written in.
 *
 * The shallow ones match too: a `<div>` wrapping the whole mail contains the attribution as surely as
 * the `<p>` that is it, because a `<br>` is all it takes to put the attribution on that wrapper's last
 * line as well. Folding from the wrapper would hide the reply along with the quote, so the walk goes in
 * document order and takes the first element that matches and has no matching child.
 *
 * **`until` ends the walk**, and it is what keeps a long conversation from costing a second to open.
 * Asking a rule about an element reads the text of everything inside it, so a walk over a reply that
 * quotes forty earlier mails — each nested one level deeper than the last, which is how Gmail and
 * Apple Mail quote — reads the innermost mail once per level above it. A Gmail thread of eighty
 * messages took a third of a second here, and twice the messages took eight times as long. The caller
 * passes the client's own marker when it has one: an answer inside or after it can never be the
 * earlier of the two, so the walk stops there and reads only the reply, not the conversation.
 */
function deepest(body: HTMLElement, matches: (element: Element) => boolean, until?: Element): Element | undefined {
    for (const element of body.querySelectorAll("*")) {
        if (element === until) {
            return undefined;
        }
        if (matches(element) && !Array.from(element.children).some(matches)) {
            return element;
        }
    }
    return undefined;
}

/** The elements a browser starts a new line for, which the source's own newlines are not. */
const BLOCKS = new Set([
    "ADDRESS",
    "BLOCKQUOTE",
    "DD",
    "DIV",
    "DL",
    "DT",
    "FIGURE",
    "FOOTER",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "HEADER",
    "HR",
    "LI",
    "OL",
    "P",
    "PRE",
    "SECTION",
    "TABLE",
    "TR",
    "UL"
]);

/**
 * A node's text as it reads on screen, one line per line: a `<br>` and the edge of a block break it,
 * and a newline in the source does not.
 *
 * It was `textContent` with the `<br>`s replaced, which kept the source's newlines as lines of their
 * own. Exchange's plain-text-to-HTML conversion writes `<br>` and then a newline after every line, so
 * each line read as a blank one followed by the text — "the line after this break" was always empty,
 * and neither the attribution nor the header block was ever found at a break to cut at — and a long
 * line the converter wrapped in the source came out as two, the second without its `>`.
 */
function screenText(node: Node): string {
    let out = "";
    const breakLine = () => {
        if (out.length > 0 && !out.endsWith("\n")) {
            out += "\n";
        }
    };
    const walk = (current: Node, pre: boolean) => {
        if (current.nodeType === Node.TEXT_NODE) {
            const text = (current.nodeValue ?? "").replace(/\r/g, "");
            out += pre ? text : text.replace(/\n+/g, " ");
            return;
        }
        const element = current.nodeType === Node.ELEMENT_NODE ? (current as Element) : undefined;
        if (element?.tagName === "BR") {
            out += "\n";
            return;
        }
        const block = element !== undefined && BLOCKS.has(element.tagName);
        if (block) {
            breakLine();
        }
        for (const child of Array.from(current.childNodes)) {
            walk(child, pre || element?.tagName === "PRE");
        }
        if (block) {
            breakLine();
        }
    };
    walk(node, false);
    return out;
}

/** An element's text line by line, so a line-anchored rule can be asked about it. See {@link screenText}. */
function lines(element: Element): string {
    return screenText(element);
}

/**
 * A `blockquote` at the very end of the message, with nothing but more of them after it.
 *
 * The weakest of the three rules and the one that needs the guard: a `blockquote` in the middle of a
 * mail is an ordinary quotation — a newsletter quoting an author, a release note quoting an issue —
 * and folding from it would hide the rest of the article. At the end of a message, after something
 * somebody wrote, it is the conversation; that is where a reply puts it and it is where nothing else
 * does. Our own thread seeds (`scripts/seed-mail.mjs`) and every client that quotes without writing an
 * attribution land here.
 */
function trailingQuote(body: HTMLElement): Element | undefined {
    const children = Array.from(columnOf(body).children).filter((child) => child.tagName !== "STYLE");
    let found: Element | undefined;
    for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (child.tagName === "BLOCKQUOTE") {
            found = child;
            continue;
        }
        // Whitespace, a `<br>`, an empty `<div>`: the padding clients leave under a quote. Anything
        // with words in it ends the trail — including a signature, which is why this stops here and
        // does not keep looking further up.
        if (hasWords(child)) {
            break;
        }
    }
    return found;
}

/**
 * The element whose children are the message's blocks, which is not always the body.
 *
 * Gmail writes `<div dir="ltr">` around everything it sends and Outlook a `<div class="WordSection1">`,
 * so a rule that reads the body's own children reads one element and learns nothing. Only a lone
 * `<div>` is descended through: a body whose single child is a `<table>` is a newsletter's layout, and
 * the rows of a layout table are not a message's blocks.
 */
function columnOf(body: HTMLElement): HTMLElement {
    let node = body;
    for (;;) {
        const children = Array.from(node.children).filter((child) => child.tagName !== "STYLE");
        if (children.length !== 1 || children[0].tagName !== "DIV") {
            return node;
        }
        node = children[0] as HTMLElement;
    }
}

/** The earlier of two elements in document order, either of which may be missing. */
function earlier(one: Element | undefined, other: Element | undefined): Element | undefined {
    if (!one || !other) {
        return one ?? other;
    }
    return one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_PRECEDING ? other : one;
}

/**
 * Where the conversation starts in this message, or nothing.
 *
 * The three rules are asked together rather than in order, and the **earliest** answer wins: a Gmail
 * reply has a `.gmail_quote` around an attribution around a `blockquote`, and all three rules fire on
 * the same trail. Taking the earliest is what makes the attribution fold with what it introduces
 * rather than being left as a dangling "On Tuesday, Bob wrote:" above a button.
 */
function quoteMarker(body: HTMLElement): Element | undefined {
    const client = body.querySelector(CLIENT_MARKERS) ?? undefined;
    // Only what comes before the client's marker is looked through, which is the only place an answer
    // could beat it (`deepest`). Its ancestors come before it in document order, so they still are.
    const attribution = attributionMarker(body, client);
    const headers = headerBlockMarker(body, client);
    const general = earlier(earlier(attribution, headers), trailingQuote(body));
    // Text quoting is the last resort, not a rule asked with the others: the element it lands on is
    // any whose text *ends* in `>` lines, which is also the container around an Outlook header block
    // whose original quotes that way — and as an ancestor it is "earlier" than the block it holds.
    const text = earlier(client, general) ? undefined : textQuoteMarker(body);
    const found = earlier(client, general) ?? text;
    // The two rules that read an element's *lines* can land on an element that is the message as
    // well as the trail. A client marker cannot: it is a wrapper the sender's client put round the
    // trail and nothing else, so it is taken as it stands.
    return found && (found === attribution || found === headers || found === text) ? splitOffQuote(found) : found;
}

/**
 * The marker, cut down to the part of itself that is actually the quote.
 *
 * `deepest` descends through *elements*, and a line is not an element. Mail clients are full of
 * bodies where the whole of a reply — greeting, answer, signature, and then "Am 18.09.2026 um 09:12
 * schrieb …:" — is one `<div>` with `<br>`s between the lines, which is what Apple Mail, iOS Mail,
 * Outlook's `WordSection1` and every "compose in a single box" web client emit. There is no deeper
 * element to find there, so the whole `<div>` was taken as the start of the trail and the fold hid
 * the message with it: a reply that read
 *
 * ```
 * Hallo Niklas,•••
 * ```
 *
 * with everything the person had written behind the button. It reproduced for every one of them,
 * which is why this is not a client quirk to add to {@link CLIENT_MARKERS} but a hole in the rule.
 *
 * So the element is **split at the line the quote begins on**: the text before the break stays where
 * it was, the rest becomes a sibling of the same kind, and that sibling is the marker {@link
 * wrapToEnd} folds from. The `<br>` that ends the message's last line travels with the quote, so the
 * blank line a client left above its attribution does not stay behind as a gap over the control.
 *
 * Nothing is split when there is nothing above the quote inside the element — which is the ordinary
 * case, an attribution in a `<div>` of its own — so the common path is a walk over the `<br>`s and no
 * mutation at all.
 */
function splitOffQuote(marker: Element): Element {
    const at = quoteBreak(marker);
    if (!at || !wordsBetween(marker, at)) {
        return marker;
    }
    return splitBefore(marker, at) ?? marker;
}

/**
 * The `<br>` the quote's first line begins after, or nothing when the element is all quote.
 *
 * Found by asking what is *after* each break rather than by counting lines against `<br>`s: the
 * source's own newlines are in `textContent` too, so the two counts disagree on any mail that was
 * pretty-printed, and disagreeing here would cut a reply in half at the wrong line.
 */
function quoteBreak(marker: Element): ChildNode | undefined {
    const breaks = Array.from(marker.querySelectorAll("br"));
    if (breaks.length === 0) {
        return undefined;
    }
    // Where a closing run of `>` lines starts, which in a plain-text conversion is where the quote does:
    // its attribution and its header block are quoted too, so they are inside the run, not above it.
    const quoted = breaks.findIndex((br) => isTextQuote(textAfter(marker, br)));
    if (isHeaderBlock(marker)) {
        // A header block runs from its first key to the end of the element — and that key may be the
        // third line of a `<div>` whose first two are a signature. When it is the *first* line there
        // is nothing above it to keep, which is the ordinary Outlook shape: the block is a `<div>` of
        // its own and cutting into it would leave `From:` standing over the control.
        if (QUOTED_HEADER.test(lines(marker).split("\n")[0] ?? "")) {
            return undefined;
        }
        const header = breaks.findIndex((br) => QUOTED_HEADER.test(firstLineAfter(marker, br)));
        const first = [quoted, header].filter((index) => index >= 0);
        return first.length > 0 ? breaks[Math.min(...first)] : undefined;
    }
    if (quoted >= 0) {
        return breaks[quoted];
    }
    // An attribution is the element's last line with words in it; the breaks below it are the blank
    // ones clients leave under it.
    for (let index = breaks.length - 1; index >= 0; index -= 1) {
        const line = firstLineAfter(marker, breaks[index]);
        if (line.trim().length === 0 && textAfter(marker, breaks[index]).trim().length === 0) {
            continue;
        }
        return isAttribution(line) ? breaks[index] : undefined;
    }
    return undefined;
}

/** Everything after `node` and inside `within`, line by line. See {@link screenText}. */
function textAfter(within: Element, node: ChildNode): string {
    const last = within.lastChild;
    if (!last) {
        return "";
    }
    const range = within.ownerDocument.createRange();
    range.setStartAfter(node);
    range.setEndAfter(last);
    return screenText(range.cloneContents());
}

/** The one line that starts directly after `node`. */
function firstLineAfter(within: Element, node: ChildNode): string {
    return textAfter(within, node).split("\n")[0] ?? "";
}

/** Whether the element says anything of its own before `node` — the test {@link wordsBefore} makes. */
function wordsBetween(within: Element, node: ChildNode): boolean {
    const range = within.ownerDocument.createRange();
    range.selectNodeContents(within);
    range.setEndBefore(node);
    return (range.cloneContents().textContent ?? "").trim().length > 0;
}

/**
 * `marker` cut in two at `at`: what was above it stays, what was at it and below becomes the element
 * this answers with.
 *
 * The same tag and the same attributes, because the half that is folded is still the sender's markup
 * and is shown again the moment somebody presses the control — a quote that loses its `dir` or its
 * `style` on the way into the wrapper is a quote that is unfolded into a different-looking mail. The
 * `id` is deliberately not carried over: two elements answering to one id is a document the sender's
 * own stylesheet can no longer be trusted against.
 */
function splitBefore(marker: Element, at: ChildNode): Element | undefined {
    const document = marker.ownerDocument;
    const last = marker.lastChild;
    if (!last || !marker.parentNode) {
        return undefined;
    }
    const range = document.createRange();
    range.setStartBefore(at);
    range.setEndAfter(last);
    const tail = document.createElement(marker.tagName.toLowerCase());
    for (const attribute of Array.from(marker.attributes)) {
        if (attribute.name.toLowerCase() !== "id") {
            tail.setAttribute(attribute.name, attribute.value);
        }
    }
    tail.append(range.extractContents());
    marker.after(tail);
    return tail;
}

/**
 * Everything from `marker` to the end of the message, wrapped so it can be hidden as one thing.
 *
 * A quote is a *suffix* of the document and not a subtree of it: Thunderbird's attribution is a
 * sibling of the `blockquote` it introduces, Outlook's header block is a sibling of the original body
 * below it, and in both the marker's parent has more of the trail after it. So the wrapping climbs:
 * the marker and its following siblings at its own level, then each ancestor's following siblings, up
 * to the body. One wrapper per level, all carrying the same attribute, all hidden and shown together.
 *
 * Text nodes are moved with the elements. A mail that ends `</blockquote>\n-- \nBob` keeps the stray
 * text where it was, rather than leaving it behind as the one line of the quote still on screen.
 */
function wrapToEnd(marker: ChildNode, document: Document): HTMLElement[] {
    const wrappers: HTMLElement[] = [];
    let from: ChildNode | null = marker;
    // The marker may be a text node — the whitespace a client leaves above its rule — so the climb is
    // from parent to parent rather than from the marker itself.
    for (let parent = marker.parentElement; parent; parent = parent.parentElement) {
        const moved: ChildNode[] = [];
        for (let sibling = from; sibling; sibling = sibling.nextSibling) {
            moved.push(sibling);
        }
        if (moved.some((child) => hasWords(child))) {
            // A `<div>` inside a `<p>` is markup the parser undoes — this is serialised back to a
            // string and re-parsed by the frame (`srcdoc`), so a wrapper the parser moves is a wrapper
            // that folds the wrong nodes. Inside phrasing content the wrapper is a `<span>`, which
            // holds whatever it is given and is hidden by the same rule.
            const wrapper = document.createElement(PHRASING.has(parent.tagName) ? "span" : "div");
            wrapper.setAttribute("data-note-quoted", "");
            wrapper.setAttribute("hidden", "");
            parent.insertBefore(wrapper, moved[0]);
            wrapper.append(...moved);
            wrappers.push(wrapper);
        }
        if (parent === document.body) {
            break;
        }
        from = parent.nextSibling;
    }
    return wrappers;
}

/**
 * The marker, moved up over what a client puts directly above its quote.
 *
 * A horizontal rule, `<div id="appendonsend"></div>`, an empty paragraph: none of them says anything,
 * all of them belong to the quote below rather than to the message above, and leaving them behind
 * gives a folded mail a rule across it with a button underneath — which looks like the fold failed.
 *
 * **Every sibling, not every sibling element**, and that distinction is the whole of a bug that hid
 * an entire reply. Outlook's web client writes the message as text nodes with `<br>`s between them
 * and then the rule and the header block, all as children of one `<div>`:
 *
 * ```html
 * <div id="divtagdefaultwrapper">Hallo Niklas,<br><br>das passt sehr gut.<br><br>Viele Grüße<br>Bob
 *   <hr><div id="divRplyFwdMsg"><b>Von:</b> …</div>…
 * ```
 *
 * Walking `previousElementSibling` from the header block steps over the rule onto a `<br>`, which is
 * wordless, and then onto the `<br>` before that — **skipping the lines between them**, because a
 * line of a message written in one box is a text node and not an element. It walked all the way to
 * the first `<br>` of the mail and folded from there, leaving "Hallo Niklas,•••" and everything the
 * person had written behind the button.
 */
function furnitureBefore(marker: ChildNode): ChildNode {
    let start: ChildNode = marker;
    for (let previous = start.previousSibling; previous; previous = start.previousSibling) {
        // A rule is furniture wherever it is. Everything else has to say nothing at all: wordless is
        // not the same as empty, since a signature's logo, a screenshot and a layout table all say
        // nothing and are still the message.
        if (!isRule(previous) && saysSomething(previous)) {
            break;
        }
        start = previous;
    }
    return start;
}

function isRule(node: ChildNode): boolean {
    return node.nodeType === Node.ELEMENT_NODE && (node as Element).tagName === "HR";
}

/** Whether a node is part of the message, rather than the furniture a client leaves round a quote. */
function saysSomething(node: ChildNode): boolean {
    if (hasWords(node)) {
        return true;
    }
    return node.nodeType === Node.ELEMENT_NODE && (node as Element).querySelector("img, picture, table") !== null;
}

/**
 * The marker, lifted to the outermost element that holds nothing but the quote.
 *
 * The rules find the element a sentence or a header block is *written in*, which is as deep as the
 * markup goes — and a client that wraps its trail puts furniture outside that wrapper. Outlook's
 * `<hr>` is a sibling of the `<div>` holding the header block, so folding from the block leaves the
 * rule drawn across the message with a button under it, which reads as a fold that failed. Climbing
 * while there is nothing of the message before us puts {@link furnitureBefore} at the level the
 * furniture is actually on.
 *
 * It is also what keeps {@link CLIENT_MARKERS} redundancy rather than machinery: with the ids
 * stripped out of that same mail, this is the step that finds the wrapper anyway.
 */
function wholeQuote(marker: Element, body: HTMLElement): Element {
    let node = marker;
    while (node.parentElement && node.parentElement !== body) {
        const parent = node.parentElement;
        let message = false;
        for (let sibling = parent.firstChild; sibling && sibling !== node; sibling = sibling.nextSibling) {
            if (saysSomething(sibling)) {
                message = true;
                break;
            }
        }
        if (message) {
            break;
        }
        node = parent;
    }
    return node;
}

/** Elements whose content model is phrasing, so a block wrapper inside one would be re-parsed out. */
const PHRASING = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "SPAN", "A", "B", "I", "EM", "STRONG", "SMALL"]);

/**
 * Whether the message says anything of its own above the quote.
 *
 * A range rather than a walk, because "before this element" spans whatever depth the marker sits at
 * and the DOM already knows how to answer that. The sender's stylesheets are dropped first: they are
 * carried in the body here (`sanitiseMailHtml`), and a mail whose every word is quoted would otherwise
 * look like it had something to say because of a `<style>` block above it.
 */
function wordsBefore(marker: ChildNode, body: HTMLElement): boolean {
    const range = body.ownerDocument.createRange();
    range.selectNodeContents(body);
    range.setEndBefore(marker);
    const before = range.cloneContents();
    for (const style of before.querySelectorAll("style")) {
        style.remove();
    }
    return (before.textContent ?? "").trim().length > 0;
}

/** What a folded body carries back: the markup, and whether there was anything to fold. */
export interface FoldedHtml {
    html: string;
    /** Whether a quoted trail was found, wrapped and hidden. */
    quoted: boolean;
}

/**
 * A sanitised mail body with its quoted trail hidden and a control left in its place.
 *
 * Run **after** `sanitiseMailHtml` and never instead of part of it: this adds markup of ours to a
 * document written by a stranger, and doing that before the stranger's own has been cleaned would mean
 * the sanitiser walking over ours.
 *
 * The state is the `hidden` attribute, and that is a decision with two reasons behind it. The frame
 * this ends up in runs no script — it cannot be given `allow-scripts` and stay a safe place to draw a
 * stranger's document (`MailHtmlView.vue`) — so whatever hides the trail has to be something the host
 * can toggle from outside, and an attribute is. And the panel's `Ctrl+F` skips elements carrying
 * `hidden` (`@note/ui/lib/find-text`), so a folded quote is out of the search the same way it is out
 * of the page: a reader who searches a mail and is told about four matches they cannot see is worse
 * off than one who is told about the one they can.
 *
 * The button is markup rather than a host control because the trail is not always at the bottom of
 * the frame — somebody who answers between the paragraphs of what they quote leaves it in the middle —
 * and a control for something in the document belongs in the document, where it moves with it.
 */
export function foldQuotedHtml(html: string): FoldedHtml {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const found = quoteMarker(parsed.body);
    if (!found) {
        return { html, quoted: false };
    }
    const marker = furnitureBefore(wholeQuote(found, parsed.body));
    // What would be left to read. A message that is nothing but the quote keeps all of it: folding
    // there leaves a mail that is one button, which tells the reader less than the quote does.
    if (!wordsBefore(marker, parsed.body)) {
        return { html, quoted: false };
    }

    const wrappers = wrapToEnd(marker, parsed);
    if (wrappers.length === 0) {
        return { html, quoted: false };
    }

    const toggle = parsed.createElement("button");
    toggle.setAttribute("type", "button");
    toggle.setAttribute("data-note-quote-toggle", "");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "Show the quoted messages");
    toggle.setAttribute("title", "Show the quoted messages");
    toggle.textContent = "•••";
    wrappers[0].parentNode?.insertBefore(toggle, wrappers[0]);

    const headStyles = Array.from(parsed.head.querySelectorAll("style"))
        .map((style) => style.outerHTML)
        .join("");
    return { html: headStyles + parsed.body.innerHTML, quoted: true };
}

/** A markdown body split into what this message says and what it quotes of the ones before it. */
export interface SplitBody {
    /** What was written now. The whole body when there is no quoted trail, or when it is all there is. */
    said: string;
    /** The quoted trail, or an empty string. */
    quoted: string;
}

/** A markdown line that is quoted text. The same test `previewOf` skips a list row's quotes by. */
function isQuote(line: string): boolean {
    return line.trimStart().startsWith(">");
}

/** The line a signature starts under (`-- `, RFC 3676 §4.3), with or without its trailing space. */
const SIGNATURE = /^-- ?$/;

/**
 * Where the quoted run ends when the mail goes on **below** it with a signature, or `undefined`.
 *
 * Thunderbird and others put the signature under the quote when the reply is written above it, and
 * then the quote is not the last thing in the mail — so {@link splitQuoted}, which folds the run that
 * closes a message, found nothing to fold and left the whole conversation open. A signature is not
 * something written *about* the quote, so it goes into the fold with it. Anything else below the
 * quote is an answer written under it, and leaves the mail as it is.
 */
function signedBelowQuote(all: string[], end: number): number | undefined {
    let last = end - 1;
    while (last >= 0 && !isQuote(all[last])) {
        last -= 1;
    }
    if (last < 0) {
        return undefined;
    }
    let next = last + 1;
    while (next < end && all[next].trim() === "") {
        next += 1;
    }
    return next < end && SIGNATURE.test(all[next]) ? last + 1 : undefined;
}

/** The first line of an unquoted header block: who the original was from. */
const HEADER_FROM = /^(?:\*\*)?(?:from|von|de|van)(?:\*\*)?\s*:/i;
/** The lines a header block must also have within a few lines of its `From:` to be one. */
const HEADER_SENT = /^(?:\*\*)?(?:sent|date|gesendet|datum|envoyé|enviado|verzonden)(?:\*\*)?\s*:/i;
const HEADER_SUBJECT = /^(?:\*\*)?(?:subject|betreff|objet|asunto|onderwerp)(?:\*\*)?\s*:/i;

/** Whether the unquoted header block of an original starts at `index`: `From:`, then a date and a subject. */
function headerBlockAt(all: string[], index: number): boolean {
    if (!HEADER_FROM.test(all[index].trim())) {
        return false;
    }
    const block = all.slice(index + 1, index + 6).map((line) => line.trim());
    return block.some((line) => HEADER_SENT.test(line)) && block.some((line) => HEADER_SUBJECT.test(line));
}

/**
 * Where an original sent **unquoted** under the reply starts, or `undefined`.
 *
 * Outlook and the corporate clients that copy it do not quote with `>`: under the reply they write
 * `-----Original Message-----` (or only a rule), a `From:`/`Sent:`/`To:`/`Subject:` block, and the
 * original as it was. The trailing-run search in {@link splitQuoted} cannot see that — it found the
 * `>` quote the *original* carried further down and folded from there, leaving the whole previous
 * mail open above the button. Everything under such a boundary is the conversation, whatever it
 * holds, so the first one is where the fold starts. Taken only below something written, since a mail
 * that is nothing but its original is a forward, and is shown as one.
 */
function originalBelow(all: string[]): { said: number; quoted: number } | undefined {
    for (let index = 0; index < all.length; index += 1) {
        const line = all[index];
        if (isQuote(line) || !(SEPARATOR.test(line.trim()) || headerBlockAt(all, index))) {
            continue;
        }
        // The rule a client draws over the header block goes with it; the blank lines above go to neither.
        let quoted = index;
        let said = index;
        const blankAbove = () => {
            while (said > 0 && all[said - 1].trim() === "") {
                said -= 1;
            }
        };
        blankAbove();
        if (said > 0 && RULE.test(all[said - 1])) {
            quoted = said - 1;
            said = quoted;
            blankAbove();
        }
        return said > 0 ? { said, quoted } : undefined;
    }
    return undefined;
}

/**
 * What a plain-text mail says, and what it quotes.
 *
 * The markdown path's half of the fold. A plain-text reply has no markup to look for, so the trail is
 * found from the end: the run of quoted lines that closes the message, and then the attribution above
 * it — "On Tuesday, Bob wrote:", `-----Original Message-----`, or the `From:`/`Subject:` block that
 * this plugin's own forward writes (`compose.ts`, `quote`). Without the attribution the fold would
 * leave that line hanging over a button, which is how a reader learns that the button is a mail
 * client's ellipsis rather than a broken heading.
 *
 * From the end and not from the first quoted line, because quoting *inline* — answering between the
 * lines of what you are replying to — is a real thing people do, and the answers in between are the
 * message. Only the tail that nothing follows is the conversation.
 */
export function splitQuoted(markdown: string): SplitBody {
    const all = markdown.split("\n");
    const original = originalBelow(all);
    if (original !== undefined) {
        return { said: all.slice(0, original.said).join("\n"), quoted: all.slice(original.quoted).join("\n") };
    }
    let start = all.length;
    // Trailing blank lines belong to whichever side ends up above them; they are not the trail.
    while (start > 0 && all[start - 1].trim() === "") {
        start -= 1;
    }
    if (start === 0) {
        return { said: markdown, quoted: "" };
    }
    if (!isQuote(all[start - 1])) {
        const quoteEnd = signedBelowQuote(all, start);
        if (quoteEnd === undefined) {
            return { said: markdown, quoted: "" };
        }
        start = quoteEnd;
    }
    while (start > 0 && (isQuote(all[start - 1]) || all[start - 1].trim() === "")) {
        start -= 1;
    }

    // What stands above the quoted lines and belongs to them: the attribution, the header block of a
    // forwarded original, and the rule this plugin's own forward draws over the pair (`compose.ts`).
    // Taken one at a time, in whatever order a client wrote them, and across the blank lines between —
    // a loop rather than a sequence of `if`s, because there is no fixed order to follow.
    for (;;) {
        let head = start;
        while (head > 0 && all[head - 1].trim() === "") {
            head -= 1;
        }
        if (head === 0) {
            break;
        }
        const line = all[head - 1];
        if (QUOTED_HEADER.test(line) || RULE.test(line)) {
            start = head - 1;
            continue;
        }
        // An attribution a client wrapped over two lines — a long date and a long address — is one
        // sentence, and the half of it above must not be left standing over the button.
        const attribution = isAttribution(line)
            ? head - 1
            : head > 1 && isAttribution(`${all[head - 2].trim()} ${line}`)
              ? head - 2
              : undefined;
        if (attribution === undefined) {
            break;
        }
        start = attribution;
    }

    const said = all.slice(0, start).join("\n");
    const quoted = all.slice(start).join("\n");
    // Nothing left to read: a bare forward is its quote, and is shown as one.
    return said.trim().length > 0 && quoted.trim().length > 0 ? { said, quoted } : { said: markdown, quoted: "" };
}
