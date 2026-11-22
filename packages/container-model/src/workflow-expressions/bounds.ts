/**
 * What an expression may not do, and how it says so: the error every stage throws and the hard bounds
 * the parser and the evaluator enforce. A module of its own because the lexer, the parser, the value
 * coercions and the evaluator all throw the same error.
 */

/** An expression that cannot be parsed or evaluated, and where in its source the trouble is. */
export class ExpressionError extends Error {
    constructor(
        message: string,
        readonly position: number
    ) {
        super(message);
        this.name = "ExpressionError";
    }
}

/** Guards against a pathological expression: nesting, work done, and the size of what comes out. */
/** How deeply the parser lets an expression nest before it refuses it. */
export const maxDepth = 40;
/** How many nodes one evaluation may visit before it is stopped. */
export const maxSteps = 10_000;
/** The longest string a function or `+` may produce. */
export const maxStringLength = 100_000;
