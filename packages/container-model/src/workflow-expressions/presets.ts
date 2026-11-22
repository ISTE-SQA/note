/**
 * What the picker offers: the transform presets and the branch presets, each a filled-in node. A module
 * of its own because it is declarative data for the catalogue and the canvas, not part of the language.
 */

// --- what the picker offers ----------------------------------------------------------------------

export interface TransformPreset {
    id: string;
    label: string;
    description: string;
    icon: string;
    group: string;
    /** The input port names the node starts with. */
    inputs: string[];
    expression: string;
}

/**
 * The presets, which are the answer to "a language is a lot to ask of somebody who wants two strings
 * joined". Each drops in a filled-in expression and the ports it refers to, so the common cases are a
 * click and the uncommon ones are the same node with the text edited.
 */
export const transformPresets: TransformPreset[] = [
    {
        id: "concat",
        label: "Join text",
        description: "Puts values one after another. Edit the expression to change the separator.",
        icon: "type",
        group: "Text & numbers",
        inputs: ["a", "b"],
        expression: 'concat(a, " ", b)'
    },
    {
        id: "today",
        label: "Today's date",
        description: "The current date as 2026-08-20. The shape is yours to change.",
        icon: "calendar-days",
        group: "Text & numbers",
        inputs: [],
        expression: 'format(now(), "YYYY-MM-DD")'
    },
    {
        id: "dateOf",
        label: "The date of",
        description: "Reads a date out of what it is given and writes it as 2026-08-20.",
        icon: "calendar-clock",
        group: "Text & numbers",
        inputs: ["a"],
        expression: 'format(a, "YYYY-MM-DD")'
    },
    {
        id: "sum",
        label: "Add up",
        description: "Arithmetic: + - * / % and brackets.",
        icon: "sigma",
        group: "Text & numbers",
        inputs: ["a", "b"],
        expression: "a + b"
    },
    {
        id: "firstOf",
        label: "First result",
        description: "The first entry of a list — a search's first hit, say.",
        icon: "list-start",
        group: "Text & numbers",
        inputs: ["a"],
        expression: "first(a)"
    },
    {
        id: "fields",
        label: "Make fields",
        description: 'An object for a create or edit step: record("append", a) adds to a document.',
        icon: "braces",
        group: "Text & numbers",
        inputs: ["a"],
        expression: 'record("append", a)'
    },
    {
        id: "expression",
        label: "Expression",
        description: "An empty one. Every function is available; the panel lists them.",
        icon: "braces",
        group: "Text & numbers",
        inputs: ["a", "b"],
        expression: ""
    }
];

/**
 * A `branch` with its condition chosen from a menu rather than written (ADR 0153).
 *
 * The same node kind, runner and ports as a hand-written branch — `preset` only tells the properties
 * panel to draw a menu over the condition, and the catalogue to offer it under its own name. A preset
 * node whose condition somebody then edits by hand is still a correct branch.
 */
export interface BranchPreset {
    id: string;
    label: string;
    description: string;
    icon: string;
    group: string;
    /** The condition it starts with: the first of {@link BranchPreset.choices}. */
    condition: string;
    /** What the menu offers. Each writes its condition verbatim. */
    choices: { id: string; label: string; condition: string }[];
}

export const branchPresets: BranchPreset[] = [
    {
        id: "priority",
        label: "Filter by priority",
        description:
            "Lets through only what is important enough — wire a priority (an event's, say) into it, and " +
            "“Yes” on to the steps that should only happen then.",
        icon: "flag",
        group: "Logic",
        condition: 'value == "high"',
        choices: [
            { id: "high", label: "High only", condition: 'value == "high"' },
            { id: "medium", label: "Medium or high", condition: 'value == "high" || value == "medium"' },
            {
                id: "low",
                label: "Any priority",
                condition: 'value == "high" || value == "medium" || value == "low"'
            },
            { id: "none", label: "No priority set", condition: 'value == ""' }
        ]
    }
];
