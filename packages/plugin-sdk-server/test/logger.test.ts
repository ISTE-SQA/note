import { describe, expect, it } from "vitest";
import { WarnOnce, type Logger } from "../src/logger.js";

function recording(): { logger: Logger; warned: string[] } {
    const warned: string[] = [];
    const ignore = (): void => {};
    return { logger: { debug: ignore, info: ignore, warn: (message) => warned.push(message), error: ignore }, warned };
}

describe("WarnOnce", () => {
    it("says a state once however many passes find it", () => {
        const { logger, warned } = recording();
        const once = new WarnOnce(logger);
        for (let pass = 0; pass < 5; pass += 1) {
            once.warn("a", "Chat 1 is not configured yet");
            once.warn("b", "Chat 2 is not configured yet");
        }
        expect(warned).toEqual(["Chat 1 is not configured yet", "Chat 2 is not configured yet"]);
    });

    it("says it again when the reason changes, or after the container was healthy", () => {
        const { logger, warned } = recording();
        const once = new WarnOnce(logger);
        once.warn("a", "no server address is stored");
        once.warn("a", "one half of the password is missing");
        once.clear("a");
        once.warn("a", "one half of the password is missing");
        expect(warned).toEqual([
            "no server address is stored",
            "one half of the password is missing",
            "one half of the password is missing"
        ]);
    });
});
