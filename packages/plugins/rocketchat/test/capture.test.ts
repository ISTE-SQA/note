import { manifest } from "../manifest";
import plugin from "../src/index";
import { describe, expect, it } from "vitest";

/**
 * The promise `searchCapture` makes (ADR 0060), checked against the code that has to keep it.
 *
 * **A type that captures must implement `reveal`.** Capture without it is strictly worse than no
 * capture: a search hit opens the client and the container the person actually clicked on is thrown
 * away, so they end up somewhere related to what they asked for, with no indication that anything
 * was dropped.
 *
 * ADR 0060 said this check belonged in `packages/server/test/manifests.test.ts`, beside the one that
 * fails an unclassified capability. That was wrong, and the reason is worth keeping: the server holds
 * the manifest but has never seen a `ContainerTypeImpl` — the implementations are browser code, in
 * this package. The check can only live where both halves are in scope, which is here.
 */
describe("search capture", () => {
    const declared = manifest.containerTypes.filter(
        (type) => (type as { searchCapture?: boolean }).searchCapture === true
    );

    it("is declared by the server and by nothing else", () => {
        // Where two capturing claims nest the outermost wins, so declaring it on the channel would
        // change nothing — and a channel is a room in a RocketChat rather than a smaller one.
        expect(declared.map((type) => type.type)).toEqual(["rocketchat-server"]);
    });

    it("is backed by a reveal on every type that declares it", () => {
        for (const type of declared) {
            const impl = plugin.containerTypes.find((candidate) => candidate.type === type.type);
            expect(impl, `${type.type} declares searchCapture but has no implementation`).toBeDefined();
            expect(impl?.reveal, `${type.type} declares searchCapture without a reveal`).toBeTypeOf("function");
        }
    });

    it("still lets a room answer for itself", () => {
        // Capture decides where a hit *opens*; it never decides what a search covers. A channel opened
        // on its own has a panel scoped to it, and that panel needs a reveal of its own.
        const channel = plugin.containerTypes.find((candidate) => candidate.type === "rocketchat-channel");
        expect(channel?.reveal).toBeTypeOf("function");
    });
});
