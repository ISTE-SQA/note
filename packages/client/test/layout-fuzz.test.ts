import {
    activateTab,
    childrenOf,
    closeTab,
    focusPane,
    leaves,
    moveTab,
    normalize,
    openBlankTab,
    openTab,
    rootOf,
    setSizes,
    splitPane,
    splitRoot,
    tabCount,
    type SplitDirection
} from "@/lib/layout-tree";
import { emptyLayout, validateLayout, type Layout, type LayoutNode } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * The pane tree under a long random sequence of everything the shell can do to it.
 *
 * `layout.test.ts` is the specification: each operation, stated once, in the case that says what it
 * means. This is the other half — the arrangements nobody would think to write down. Real windows get
 * into them: a pane's last tab is dragged into the pane beside it while a third is being split three
 * levels down, and the interesting bugs live in what the repair pass then has to do about it.
 *
 * Every invariant checked here is one the rest of the shell relies on without checking:
 *
 * - The document is a tree `validateLayout()` accepts, because the store saves it without looking.
 * - No empty pane and no one-child split survive an operation, because both draw as a gap.
 * - A **parent comes before its children** in the flat list. `prune` collapses a split by putting the
 *   survivor at the split's own index, which is the right slot only while that holds.
 * - Splitting and moving a tab neither lose one nor invent one.
 * - `normalize` is a fixed point, or a saved workspace can never be equal to itself (ADR 0019).
 *
 * Seeded, so a failure is reproducible: the message carries the seed and the history that produced it.
 */

/** A small deterministic PRNG — the same seed is the same run, on every machine. */
function mulberry(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = Math.imul(state ^ (state >>> 15), 1 | state);
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function problems(layout: Layout): string[] {
    const found: string[] = [];
    const invalid = validateLayout(layout);
    if (invalid) {
        found.push(`not a tree: ${invalid}`);
    }
    if (leaves(layout).length === 0) {
        found.push("nothing to open into");
    }

    for (const node of layout.nodes) {
        if (node.direction !== null) {
            const children = childrenOf(layout, node.id);
            if (children.length < 2) {
                found.push(`split ${node.id} has ${children.length} children`);
            }
        } else if (node.tabs.length === 0 && layout.nodes.length > 1) {
            found.push(`empty pane ${node.id} beside others`);
        }
        if (node.size <= 0) {
            found.push(`size ${node.size} on ${node.id}`);
        }
    }

    const at = new Map(layout.nodes.map((node, index) => [node.id, index]));
    for (const node of layout.nodes) {
        if (node.parentId !== null && (at.get(node.parentId) ?? -1) > at.get(node.id)!) {
            found.push(`${node.id} comes before its parent ${node.parentId}`);
        }
    }

    const root = rootOf(layout);
    if (!root) {
        found.push("no root");
    } else {
        const seen = new Set<string>();
        const walk = (node: LayoutNode): void => {
            if (seen.has(node.id)) {
                return;
            }
            seen.add(node.id);
            childrenOf(layout, node.id).forEach(walk);
        };
        walk(root);
        if (seen.size !== layout.nodes.length) {
            found.push(`${layout.nodes.length - seen.size} nodes hang off nothing`);
        }
    }

    const settled = normalize(layout);
    if (JSON.stringify(normalize(settled)) !== JSON.stringify(settled)) {
        found.push("normalize is not a fixed point");
    }
    return found;
}

const directions: SplitDirection[] = ["left", "right", "up", "down"];

function tabIdsOf(layout: Layout): Set<string> {
    return new Set(layout.nodes.flatMap((node) => node.tabs.map((tab) => tab.id)));
}

describe("the pane tree, fuzzed", () => {
    it("stays a tree through any sequence of operations", () => {
        for (let seed = 1; seed <= 500; seed += 1) {
            const random = mulberry(seed);
            const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];
            let layout = emptyLayout("pane-root");
            const history: string[] = [];

            for (let step = 0; step < 50; step += 1) {
                const pane = pick(leaves(layout));
                const tabs = layout.nodes.flatMap((node) => node.tabs);
                const before = tabIdsOf(layout);
                const operation = Math.floor(random() * 8);
                // The three that move a tab from one place to another must end with exactly the tabs
                // they started with.
                let conserving = false;

                if (operation === 0) {
                    const id = `01912f00-0000-7000-8000-0000${String(step).padStart(8, "0")}`;
                    layout = openTab(layout, id, { paneId: pane.id, preview: random() < 0.4 }).layout;
                    history.push(`open a container in ${pane.id}`);
                } else if (operation === 1) {
                    layout = openBlankTab(layout, random() < 0.5 ? "start" : "chat", { paneId: pane.id }).layout;
                    history.push(`open a blank tab in ${pane.id}`);
                } else if (operation === 2 && tabs.length > 0) {
                    const tab = pick(tabs);
                    const direction = pick(directions);
                    conserving = true;
                    layout = splitPane(layout, pane.id, direction, tab).layout;
                    history.push(`split ${pane.id} ${direction} with ${tab.id}`);
                } else if (operation === 3 && tabs.length > 0) {
                    const tab = pick(tabs);
                    conserving = true;
                    layout = splitRoot(layout, pick(directions), tab, { share: 0.2 + random() * 0.5 }).layout;
                    history.push(`open ${tab.id} in a column of its own`);
                } else if (operation === 4 && tabs.length > 0) {
                    const tab = pick(tabs);
                    conserving = true;
                    layout = moveTab(layout, tab.id, pane.id, Math.floor(random() * (pane.tabs.length + 1)));
                    history.push(`move ${tab.id} into ${pane.id}`);
                } else if (operation === 5 && tabs.length > 0) {
                    const tab = pick(tabs);
                    const owner = layout.nodes.find((node) => node.tabs.some((held) => held.id === tab.id))!;
                    layout = closeTab(layout, owner.id, tab.id);
                    history.push(`close ${tab.id}`);
                } else if (operation === 6) {
                    const splits = layout.nodes.filter((node) => node.direction !== null);
                    if (splits.length > 0) {
                        const split = pick(splits);
                        const sizes = childrenOf(layout, split.id).map(() => 10 + random() * 90);
                        layout = setSizes(layout, split.id, sizes);
                        history.push(`drag the dividers of ${split.id}`);
                    }
                } else {
                    layout = focusPane(layout, pane.id);
                    if (pane.tabs.length > 0) {
                        layout = activateTab(layout, pane.id, pick(pane.tabs).id);
                    }
                    history.push(`go to ${pane.id}`);
                }

                const found = problems(layout);
                if (conserving) {
                    const after = tabIdsOf(layout);
                    for (const id of before) {
                        if (!after.has(id)) {
                            found.push(`tab ${id} vanished`);
                        }
                    }
                    for (const id of after) {
                        if (!before.has(id)) {
                            found.push(`tab ${id} appeared from nowhere`);
                        }
                    }
                }

                expect(
                    found,
                    `seed ${seed}, step ${step}, ${tabCount(layout)} tabs\n${history.join("\n")}\n${JSON.stringify(layout)}`
                ).toEqual([]);
            }
        }
    });
});
