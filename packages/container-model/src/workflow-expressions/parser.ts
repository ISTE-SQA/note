/**
 * Source text to syntax tree: the hand-written lexer, the Pratt parser and the cache of trees already
 * built. A module of its own because nothing here evaluates — the evaluator and the static checks
 * (`namesIn`, `membersIn`, `checkExpression`) all start from the tree this hands them.
 */

import { ExpressionError, maxDepth } from "./bounds.js";

// --- lexer ---------------------------------------------------------------------------------------

type TokenType = "number" | "string" | "name" | "op" | "end";

interface Token {
    type: TokenType;
    value: string;
    position: number;
}

const operators = [
    "&&",
    "||",
    "==",
    "!=",
    "<=",
    ">=",
    "<",
    ">",
    "+",
    "-",
    "*",
    "/",
    "%",
    "!",
    "(",
    ")",
    ",",
    ".",
    "[",
    "]",
    "?",
    ":"
];

/**
 * The string literal opened by the quote at `start`: its text with `\n`, `\t` and any other escaped
 * character read, and the index just past the closing quote. Throws when the quote is never closed.
 */
function lexString(source: string, start: number, quote: string): { text: string; next: number } {
    let i = start + 1;
    let text = "";
    while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < source.length) {
            const escaped = source[i + 1]!;
            text += escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped;
            i += 2;
            continue;
        }
        text += source[i];
        i += 1;
    }
    if (i >= source.length) {
        throw new ExpressionError("This quote is never closed.", start);
    }
    return { text, next: i + 1 };
}

function lex(source: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    while (i < source.length) {
        const char = source[i]!;
        if (/\s/.test(char)) {
            i += 1;
            continue;
        }
        if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
            const start = i;
            while (i < source.length && /[0-9.]/.test(source[i]!)) {
                i += 1;
            }
            tokens.push({ type: "number", value: source.slice(start, i), position: start });
            continue;
        }
        if (char === '"' || char === "'") {
            const start = i;
            const read = lexString(source, i, char);
            i = read.next;
            tokens.push({ type: "string", value: read.text, position: start });
            continue;
        }
        if (/[A-Za-z_$]/.test(char)) {
            const start = i;
            while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) {
                i += 1;
            }
            tokens.push({ type: "name", value: source.slice(start, i), position: start });
            continue;
        }
        const operator = operators.find((candidate) => source.startsWith(candidate, i));
        if (!operator) {
            throw new ExpressionError(`${char} means nothing here.`, i);
        }
        tokens.push({ type: "op", value: operator, position: i });
        i += operator.length;
    }
    tokens.push({ type: "end", value: "", position: source.length });
    return tokens;
}

// --- parser --------------------------------------------------------------------------------------

/** The syntax tree the parser builds and the evaluator walks. */
export type Node =
    | { kind: "literal"; value: unknown }
    | { kind: "name"; name: string; position: number }
    | { kind: "unary"; operator: string; operand: Node; position: number }
    | { kind: "binary"; operator: string; left: Node; right: Node; position: number }
    | { kind: "conditional"; test: Node; then: Node; otherwise: Node }
    | { kind: "call"; name: string; args: Node[]; position: number }
    | { kind: "member"; target: Node; name: string; position: number }
    | { kind: "index"; target: Node; index: Node; position: number };

/** Binding powers. `??`-shaped coalescing is a function (`coalesce`), not an operator. */
const binding: Record<string, number> = {
    "||": 1,
    "&&": 2,
    "==": 3,
    "!=": 3,
    "<": 4,
    "<=": 4,
    ">": 4,
    ">=": 4,
    "+": 5,
    "-": 5,
    "*": 6,
    "/": 6,
    "%": 6
};

class Parser {
    private index = 0;

    constructor(private readonly tokens: Token[]) {}

    private peek(): Token {
        return this.tokens[this.index]!;
    }

    private next(): Token {
        return this.tokens[this.index++]!;
    }

    private expect(value: string): Token {
        const token = this.next();
        if (token.value !== value) {
            throw new ExpressionError(`Expected ${value} here.`, token.position);
        }
        return token;
    }

    parse(): Node {
        const node = this.expression(0, 0);
        const trailing = this.peek();
        if (trailing.type !== "end") {
            throw new ExpressionError(`${trailing.value} is not expected here.`, trailing.position);
        }
        return node;
    }

    private expression(minimum: number, depth: number): Node {
        if (depth > maxDepth) {
            throw new ExpressionError("This expression nests too deeply.", this.peek().position);
        }
        let left = this.unary(depth);
        for (;;) {
            const token = this.peek();
            if (token.type !== "op") {
                break;
            }
            if (token.value === "?") {
                if (minimum > 0) {
                    break;
                }
                this.next();
                const then = this.expression(0, depth + 1);
                this.expect(":");
                const otherwise = this.expression(0, depth + 1);
                left = { kind: "conditional", test: left, then, otherwise };
                continue;
            }
            const power = binding[token.value];
            if (power === undefined || power < minimum) {
                break;
            }
            this.next();
            const right = this.expression(power + 1, depth + 1);
            left = { kind: "binary", operator: token.value, left, right, position: token.position };
        }
        return left;
    }

    private unary(depth: number): Node {
        const token = this.peek();
        if (token.type === "op" && (token.value === "!" || token.value === "-")) {
            this.next();
            return { kind: "unary", operator: token.value, operand: this.unary(depth + 1), position: token.position };
        }
        return this.postfix(this.primary(depth), depth);
    }

    private postfix(target: Node, depth: number): Node {
        let node = target;
        for (;;) {
            const token = this.peek();
            if (token.type !== "op") {
                return node;
            }
            if (token.value === ".") {
                this.next();
                const name = this.next();
                if (name.type !== "name") {
                    throw new ExpressionError("A name has to follow a dot.", name.position);
                }
                node = { kind: "member", target: node, name: name.value, position: name.position };
                continue;
            }
            if (token.value === "[") {
                this.next();
                const index = this.expression(0, depth + 1);
                this.expect("]");
                node = { kind: "index", target: node, index, position: token.position };
                continue;
            }
            return node;
        }
    }

    private primary(depth: number): Node {
        const token = this.next();
        if (token.type === "number") {
            const value = Number(token.value);
            if (!Number.isFinite(value)) {
                throw new ExpressionError(`${token.value} is not a number.`, token.position);
            }
            return { kind: "literal", value };
        }
        if (token.type === "string") {
            return { kind: "literal", value: token.value };
        }
        if (token.type === "name") {
            if (token.value === "true") {
                return { kind: "literal", value: true };
            }
            if (token.value === "false") {
                return { kind: "literal", value: false };
            }
            if (token.value === "null") {
                return { kind: "literal", value: null };
            }
            if (this.peek().value === "(" && this.peek().type === "op") {
                this.next();
                const args: Node[] = [];
                if (this.peek().value !== ")") {
                    for (;;) {
                        args.push(this.expression(0, depth + 1));
                        if (this.peek().value === ",") {
                            this.next();
                            continue;
                        }
                        break;
                    }
                }
                this.expect(")");
                return { kind: "call", name: token.value, args, position: token.position };
            }
            return { kind: "name", name: token.value, position: token.position };
        }
        if (token.value === "(") {
            const node = this.expression(0, depth + 1);
            this.expect(")");
            return node;
        }
        throw new ExpressionError(
            token.value ? `${token.value} is not expected here.` : "The expression ends early.",
            token.position
        );
    }
}

const cache = new Map<string, Node>();

/** Parses once and remembers, because a graph on a schedule evaluates the same string for ever. */
export function parse(source: string): Node {
    let node = cache.get(source);
    if (!node) {
        node = new Parser(lex(source)).parse();
        if (cache.size > 500) {
            cache.clear();
        }
        cache.set(source, node);
    }
    return node;
}
