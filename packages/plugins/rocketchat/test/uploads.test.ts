import { readUploadPolicy } from "../src/lib/config.js";
import type { Container } from "@note/protocol";
import { acceptableExport } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * What this server will take as an attachment (ADR 0006).
 *
 * It exists because of one delivered failure: a diagram's best export is an SVG, the composer said it
 * accepted `image/*`, and `rooms.upload` answered `400 error-invalid-file-type` — `image/svg+xml` is
 * in a stock RocketChat's `FileUpload_MediaTypeBlackList`, because an SVG is a document that can carry
 * script. A wildcard cannot have a hole in it, so the server's own two lists are mirrored and read.
 */

const server = (uploads: unknown): Container => ({ config: { uploads } }) as unknown as Container;

describe("the server's upload policy", () => {
    it("is a stock RocketChat's own answer when the server has not been asked", () => {
        // Not "anything": a server nobody has asked must not look more permissive than a real one,
        // which is exactly the assumption that sent an SVG to a server that refuses them.
        expect(readUploadPolicy(undefined)).toEqual({
            allow: ["image/*", "application/pdf"],
            deny: ["image/svg+xml"]
        });
        expect(readUploadPolicy(server(undefined))).toEqual({
            allow: ["image/*", "application/pdf"],
            deny: ["image/svg+xml"]
        });
    });

    it("is read as the mirror wrote it", () => {
        expect(readUploadPolicy(server({ allow: ["image/png"], deny: ["application/pdf"] }))).toEqual({
            allow: ["image/png"],
            deny: ["application/pdf"]
        });
    });

    it("reads an empty whitelist as 'no restriction', narrowed to what a chat message is for", () => {
        // The two empties mean opposite things upstream. An empty whitelist allows everything, which
        // is not a reason to post an `.ics` into a room — the server's list narrows this composer's
        // intent and never widens it.
        const policy = readUploadPolicy(server({ allow: [], deny: ["image/svg+xml"] }));
        expect(policy.allow).toEqual(["image/*", "application/pdf"]);
        expect(policy.deny).toEqual(["image/svg+xml"]);
    });

    it("believes an empty deny list, because that is a server that really has none", () => {
        // The record of having asked is the array, not its contents. Defaulting this back to the
        // stock blacklist would override the server's own answer with a guess.
        expect(readUploadPolicy(server({ allow: [], deny: [] })).deny).toEqual([]);
    });

    it("ignores a config somebody else wrote", () => {
        expect(readUploadPolicy(server("nonsense")).deny).toEqual(["image/svg+xml"]);
        expect(readUploadPolicy(server({ allow: [1, null] })).deny).toEqual(["image/svg+xml"]);
        expect(readUploadPolicy(server({ deny: "image/svg+xml" })).deny).toEqual(["image/svg+xml"]);
    });

    it("refuses the SVG that produced this file, and keeps the PDF beside it", () => {
        const { allow, deny } = readUploadPolicy(undefined);
        expect(acceptableExport("image/svg+xml", allow, deny)).toBe(false);
        expect(acceptableExport("image/png", allow, deny)).toBe(true);
        expect(acceptableExport("application/pdf", allow, deny)).toBe(true);
        // And an appointment is still not something a chat client does anything with.
        expect(acceptableExport("text/calendar", allow, deny)).toBe(false);
    });

    it("allows an SVG on an instance that has been configured to take one", () => {
        // The point of asking the server rather than hardcoding a list: this is a legal RocketChat.
        const { allow, deny } = readUploadPolicy(server({ allow: ["image/*"], deny: [] }));
        expect(acceptableExport("image/svg+xml", allow, deny)).toBe(true);
    });
});
