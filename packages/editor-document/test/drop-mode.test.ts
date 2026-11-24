import { BLOCK_DRAG_TYPE, CONTAINER_DRAG_TYPE } from "@note/protocol";
import { describe, expect, it } from "vitest";
import { dropEffectFor, dropModeOf } from "../src/editor/drop-mode.js";

/** The part of a `DragEvent` the rule reads: the flavours in the air, and shift. */
function drag(types: string[], shiftKey = false): DragEvent {
    return { shiftKey, dataTransfer: { types } } as unknown as DragEvent;
}

const row = [CONTAINER_DRAG_TYPE];
const block = [CONTAINER_DRAG_TYPE, BLOCK_DRAG_TYPE];

describe("dropModeOf", () => {
    it("references by default in a page, and embeds with shift", () => {
        expect(dropModeOf(drag(row), "link")).toBe("link");
        expect(dropModeOf(drag(row, true), "link")).toBe("embed");
    });

    it("embeds by default in a composer, and references with shift", () => {
        expect(dropModeOf(drag(row))).toBe("embed");
        expect(dropModeOf(drag(row, true))).toBe("link");
    });

    it("keeps a moved block an embed in a page, with shift for a reference", () => {
        expect(dropModeOf(drag(block), "link")).toBe("embed");
        expect(dropModeOf(drag(block, true), "link")).toBe("link");
    });

    it("shows a reference as a link on the cursor and an embed as a copy", () => {
        expect(dropEffectFor("link")).toBe("link");
        expect(dropEffectFor("embed")).toBe("copy");
    });
});
