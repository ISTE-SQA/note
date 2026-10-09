import { describe, expect, it } from "vitest";
import { answerRange } from "../src/byte-range.js";

/**
 * The part of a kept file a player asks for (`byte-range.ts`). A `<video>` seeks by asking for the
 * bytes at the new position, so each of these is a seek that either works or does not.
 */
const file = Buffer.from(Array.from({ length: 100 }, (_, index) => index));

describe("a range of a file this machine holds", () => {
    it("is the whole file, said to be rangeable, when nothing was asked for", () => {
        const answer = answerRange(file, undefined);
        expect(answer.status).toBe(200);
        expect(answer.body).toEqual(file);
        expect(answer.headers).toEqual({ "accept-ranges": "bytes", "content-length": "100" });
    });

    it("is the bytes asked for, and says which, for an open range from the start", () => {
        const answer = answerRange(file, "bytes=0-");
        expect(answer.status).toBe(206);
        expect(answer.body.length).toBe(100);
        expect(answer.headers["content-range"]).toBe("bytes 0-99/100");
    });

    it("is the middle of the file for a seek into it", () => {
        const answer = answerRange(file, "bytes=40-49");
        expect(answer.status).toBe(206);
        expect([...answer.body]).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 48, 49]);
        expect(answer.headers["content-range"]).toBe("bytes 40-49/100");
        expect(answer.headers["content-length"]).toBe("10");
    });

    it("is the end of the file for a suffix, which is how a player finds an index stored last", () => {
        const answer = answerRange(file, "bytes=-5");
        expect(answer.status).toBe(206);
        expect([...answer.body]).toEqual([95, 96, 97, 98, 99]);
        expect(answer.headers["content-range"]).toBe("bytes 95-99/100");
    });

    it("stops at the end of the file for a range that runs past it", () => {
        const answer = answerRange(file, "bytes=90-500");
        expect(answer.status).toBe(206);
        expect(answer.headers["content-range"]).toBe("bytes 90-99/100");
    });

    it("refuses a range that starts past the end, rather than sending the file again", () => {
        const answer = answerRange(file, "bytes=100-");
        expect(answer.status).toBe(416);
        expect(answer.body.length).toBe(0);
        expect(answer.headers["content-range"]).toBe("bytes */100");
    });

    it("is the whole file for a header it does not interpret, which a server may always answer", () => {
        expect(answerRange(file, "bytes=0-1,5-6").status).toBe(200);
        expect(answerRange(file, "items=0-1").status).toBe(200);
    });
});
