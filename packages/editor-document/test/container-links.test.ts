// @vitest-environment jsdom
import { containerIdOfLink } from "../src/container-link";
import { describe, expect, it } from "vitest";

/**
 * A link to a container in this instance is that container (`nodes.ts`).
 *
 * It matters because of the round trip: an embed cannot leave the building as `!embed[…]`, so what a
 * message carries to RocketChat or to somebody's Outlook is a link — and the copy that comes back
 * through the mirror has to be recognised as what was sent.
 */

/** Whatever jsdom is pretending to serve from. The rule is about *this* origin, not a fixed one. */
const here = window.location.origin;

describe("containerIdOfLink", () => {
    const id = "019ff718-3a5e-7524-b39a-4ff21aeeb9d8";

    it("reads a container id off an absolute link to this instance", () => {
        expect(containerIdOfLink(`${here}/c/${id}`)).toBe(id);
    });

    it("and off a relative one, which is what a mirrored body sometimes carries", () => {
        expect(containerIdOfLink(`/c/${id}`)).toBe(id);
    });

    it("refuses another origin, because somebody else's /c/ is somebody else's page", () => {
        expect(containerIdOfLink(`https://note.other.example/c/${id}`)).toBeUndefined();
    });

    it("refuses anything that is not a container id", () => {
        expect(containerIdOfLink(`${here}/c/not-an-id`)).toBeUndefined();
        expect(containerIdOfLink(`${here}/c/${id}/edit`)).toBeUndefined();
        expect(containerIdOfLink(`${here}/search?q=x`)).toBeUndefined();
    });

    it("refuses a URL it cannot parse rather than throwing into a render", () => {
        expect(containerIdOfLink("http://[::bad")).toBeUndefined();
    });
});
