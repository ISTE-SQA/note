import type { StreamParser, StringStream } from "@codemirror/language";

/**
 * Monarch, run by CodeMirror.
 *
 * HyLiMo ships its syntax highlighting as a **Monarch** grammar (`@hylimo/monaco-editor-support`),
 * because its own editors are Monaco. It is not a grammar anybody should transcribe: SyncScript has
 * no keywords, so every token is decided structurally — an identifier is a *function* if a `(` or a
 * `{` follows it on the same line, a *property* if a `.` precedes it, and a plain variable
 * otherwise — and the three identifier shapes (symbolic, alphanumeric, backticked) are spelled out
 * as one regex that appears five times with small deliberate differences. A hand port would be a
 * second grammar that has to be kept equal to the first one, and the ways it could quietly stop
 * being equal are exactly the ways nobody notices.
 *
 * So this file ports the *engine* instead, and the grammar stays upstream's: {@link monarchLanguage}
 * takes the published `IMonarchLanguage` object and runs it as a CodeMirror {@link StreamParser}.
 * A version bump of the alpha brings grammar fixes with it and this file does not change.
 *
 * ### The subset
 *
 * Monarch is a large specification and SyncScript's grammar uses a corner of it: regex rules with a
 * token and an optional `next`/`switchTo`, `@rematch`, `{ include: "@state" }`, and `@pop`. What is
 * **not** implemented, because the grammar does not use it, is: `@cases` guards, `$0`/`$S2`
 * substitutions, `@brackets`, `@keywords`-style attribute lookups, `@popall`, `nextEmbedded`, and
 * state *attributes* (`@state.attr` resolving to `state` when `state.attr` does not exist — here
 * every dotted name is a real entry in the tokenizer). An action this engine does not understand
 * falls back to the default token rather than throwing: a highlighter is not worth a blank pane.
 *
 * ### Lines, and the newline that is not there
 *
 * The grammar is written with `includeLF`, so `\n` is a character its rules match and one of them —
 * `expression.after`'s — uses it to decide that an expression has ended. CodeMirror hands a parser
 * one line at a time with no newline in it. The transition is therefore applied at the *start* of
 * each line instead, by matching the rules against a synthetic `"\n"` and keeping only the state
 * change ({@link applyNewline}). That is a faithful translation rather than a special case: the
 * states where a newline changes nothing — inside a block comment, inside an unterminated string —
 * are the ones whose rules say so, and they say so here too.
 */

/** One action of a Monarch rule, in the shape the grammar writes them. */
interface MonarchAction {
    token?: string;
    next?: string;
    switchTo?: string;
    /** Monaco's bracket-pair colouring. CodeMirror decides brackets from the text, so it is ignored. */
    bracket?: string;
}

/**
 * Monarch's two rule shorthands, both of which the SyncScript grammar uses: `[regex, action]` and
 * `[regex, token, next]` — the three-element form is how the block-comment rules push and pop, and
 * reading it as the two-element one is a comment that opens and never closes.
 */
type MonarchRule = [RegExp | string, string | MonarchAction] | [RegExp | string, string, string] | { include: string };

/** The part of Monaco's `IMonarchLanguage` this engine reads. */
export interface MonarchGrammar {
    defaultToken?: string;
    start?: string;
    tokenizer: Record<string, MonarchRule[]>;
}

/** A rule with its regex made sticky, so it can be matched at an offset without slicing the line. */
interface CompiledRule {
    readonly regex: RegExp;
    readonly token: string | undefined;
    readonly next: string | undefined;
    readonly switchTo: string | undefined;
}

/** The parser's state: Monarch's state stack, innermost last. */
export interface MonarchState {
    stack: string[];
}

/**
 * `@state`, `state` and `@pop` all reach this. Monarch strips a leading `@` when it compiles a
 * grammar, so the two spellings are the same state — and the SyncScript grammar uses both.
 */
function stateName(raw: string): string {
    return raw.startsWith("@") ? raw.slice(1) : raw;
}

/**
 * The rules of one state, with every `{ include }` spliced in where it stood.
 *
 * Order is the whole semantics of a Monarch state — the first rule that matches wins — so an include
 * has to contribute its rules *at the position of the include*, not before or after the rest. The
 * SyncScript grammar depends on this twice over: `expression.after.access` ends by including
 * `expression.after`, which ends by including `expression`, so a character none of the three
 * handles specially is matched by the innermost state's catch-alls.
 */
function expand(tokenizer: Record<string, MonarchRule[]>, name: string, seen: Set<string>): MonarchRule[] {
    if (seen.has(name)) {
        // A cycle would be a broken grammar rather than a legal one; stopping is better than hanging.
        return [];
    }
    seen.add(name);
    const rules: MonarchRule[] = [];
    for (const rule of tokenizer[name] ?? []) {
        if (Array.isArray(rule)) {
            rules.push(rule);
        } else {
            rules.push(...expand(tokenizer, stateName(rule.include), seen));
        }
    }
    seen.delete(name);
    return rules;
}

function compile(grammar: MonarchGrammar): Map<string, CompiledRule[]> {
    const compiled = new Map<string, CompiledRule[]>();
    for (const name of Object.keys(grammar.tokenizer)) {
        const rules: CompiledRule[] = [];
        for (const rule of expand(grammar.tokenizer, name, new Set())) {
            if (!Array.isArray(rule)) {
                continue;
            }
            const [pattern, action, shorthandNext] = rule;
            const source = typeof pattern === "string" ? pattern : pattern.source;
            const flags = typeof pattern === "string" ? "" : pattern.flags.replace(/[gy]/g, "");
            rules.push({
                // Sticky rather than anchored with `^`: the match has to start at the cursor while
                // the lookaheads still see the rest of the line, which is what Monarch does when it
                // matches an anchored pattern against the remainder of a line.
                regex: new RegExp(source, `${flags}y`),
                token: typeof action === "string" ? action : action.token,
                next: typeof action === "string" ? shorthandNext : action.next,
                switchTo: typeof action === "string" ? undefined : action.switchTo
            });
        }
        compiled.set(name, rules);
    }
    return compiled;
}

/** Applies a rule's `next`/`switchTo` to the stack. Returns whether anything moved. */
function transition(state: MonarchState, rule: CompiledRule): boolean {
    if (rule.switchTo !== undefined) {
        state.stack[state.stack.length - 1] = stateName(rule.switchTo);
        return true;
    }
    if (rule.next === undefined) {
        return false;
    }
    const next = stateName(rule.next);
    if (next === "pop") {
        // Never empty: the outermost state is what a document that closed one brace too many keeps
        // being tokenized in, and the alternative is a stack underflow half way down a file.
        if (state.stack.length > 1) {
            state.stack.pop();
        }
        return true;
    }
    if (next === "push") {
        state.stack.push(state.stack[state.stack.length - 1]!);
        return true;
    }
    state.stack.push(next);
    return true;
}

/**
 * How many times a `@rematch` may re-run the matcher for one position before the engine gives up.
 *
 * `@rematch` deliberately does not consume input — it exists so that a character can be re-read in
 * another state, which is how `{` becomes a block opener in this grammar — so a grammar that
 * rematched in a cycle would spin. Monaco has the same guard for the same reason.
 */
const maxRematch = 10;

/** A compiled grammar as the stream parser reads it: its states, the token names, and its default token. */
interface Tokenizer {
    readonly states: CompiledStates;
    readonly tokens: (token: string) => string | null;
    readonly fallback: string | undefined;
}

/**
 * Reads one token at `stream`'s position, moving `state` through the grammar's transitions; the
 * stream parser's `token`. An unmatched character is consumed as the grammar's default token.
 */
function nextToken(tokenizer: Tokenizer, stream: StringStream, state: MonarchState): string | null {
    const { states, tokens, fallback } = tokenizer;
    if (stream.sol()) {
        applyNewline(states, state);
    }
    const input = stream.string;
    for (let attempt = 0; attempt < maxRematch; attempt++) {
        const found = match(states, state, input, stream.pos);
        if (found === undefined) {
            break;
        }
        if (found.rule.token === "@rematch") {
            // No text is consumed on purpose; the transition is the point. If the rule turns
            // out not to move the stack, falling through would loop, so treat it as a miss.
            if (transition(state, found.rule)) {
                continue;
            }
            break;
        }
        if (found.length === 0) {
            // A zero-width match that changes state is legal and useful; one that does not
            // would leave the stream where it was, forever.
            if (transition(state, found.rule)) {
                continue;
            }
            break;
        }
        stream.pos += found.length;
        transition(state, found.rule);
        return found.rule.token !== undefined ? tokens(found.rule.token) : null;
    }
    // Monarch's own fallback: no rule matched here, so one character is consumed as the
    // default token and the state is left alone. It is what keeps an unterminated string
    // from stopping the tokenizer at the newline it cannot match.
    stream.pos += 1;
    return fallback !== undefined ? tokens(fallback) : null;
}

/**
 * Turns a Monarch grammar into a CodeMirror stream parser.
 *
 * `tokens` maps the grammar's token names onto the names CodeMirror resolves to highlighting tags;
 * a name it does not answer for is unstyled, which is the right default for `white`.
 */
export function monarchLanguage(
    grammar: MonarchGrammar,
    tokens: (token: string) => string | null
): StreamParser<MonarchState> {
    const states = compile(grammar);
    const start = stateName(grammar.start ?? Object.keys(grammar.tokenizer)[0]!);
    const fallback = grammar.defaultToken;
    const tokenizer: Tokenizer = { states, tokens, fallback };

    return {
        name: "syncscript",

        startState(): MonarchState {
            return { stack: [start] };
        },

        copyState(state: MonarchState): MonarchState {
            return { stack: [...state.stack] };
        },

        token(stream: StringStream, state: MonarchState): string | null {
            return nextToken(tokenizer, stream, state);
        },

        blankLine(state: MonarchState): void {
            // `token` is never called for a line with no characters, so this is the only place the
            // newline before it can be accounted for.
            applyNewline(states, state);
        },

        /**
         * One unit per open brace.
         *
         * The state stack *is* the brace depth in this grammar and nothing else: `(` and `[` switch
         * the current state rather than pushing one, and only `{` … `}` push and pop. So the depth
         * is read off the stack rather than counted again, and a line that starts by closing a block
         * is dedented to the level of the line that opened it.
         */
        indent(state: MonarchState, textAfter: string, context): number | null {
            const depth = state.stack.length - 1 - (textAfter.startsWith("}") ? 1 : 0);
            return Math.max(0, depth) * context.unit;
        },

        languageData: {
            commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
            closeBrackets: { brackets: ["(", "[", "{", '"', "`"] },
            indentOnInput: /^\s*\}$/
        }
    };
}

/** A grammar's states, compiled: each state's rules in the order they are tried. */
type CompiledStates = ReturnType<typeof compile>;

/** The rule that matches at `pos`, or undefined. `input` is the whole line. */
function match(
    states: CompiledStates,
    state: MonarchState,
    input: string,
    pos: number
): { rule: CompiledRule; length: number } | undefined {
    const rules = states.get(state.stack[state.stack.length - 1]!) ?? [];
    for (const rule of rules) {
        rule.regex.lastIndex = pos;
        const found = rule.regex.exec(input);
        if (found !== null) {
            return { rule, length: found[0].length };
        }
    }
    return undefined;
}

/**
 * The state change the newline at the end of the previous line would have caused.
 *
 * Run for its transition only: the token it would have produced covers a character CodeMirror
 * does not give a parser, and `white` is unstyled anyway.
 */
function applyNewline(states: CompiledStates, state: MonarchState): void {
    for (let attempt = 0; attempt < maxRematch; attempt++) {
        const found = match(states, state, "\n", 0);
        if (found === undefined) {
            return;
        }
        const rematch = found.rule.token === "@rematch";
        const moved = transition(state, found.rule);
        if (!rematch || !moved) {
            return;
        }
    }
}
