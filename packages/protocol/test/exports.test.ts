import {
    acceptableExport,
    defaultExportOffers,
    exportFilename,
    mimeMatches,
    negotiateExport,
    type ExportOffer
} from "../src/exports.js";
import { describe, expect, it } from "vitest";

/**
 * The two halves of "which file does this leave as" (§5.2), as pure functions.
 *
 * They are here rather than beside either caller because the rule is the *protocol's*: a container
 * type writes the first half in its own plugin, a destination writes the second in another, and
 * neither ever sees the other's list. If this file is right, every pair of them is.
 */

const EVENT: ExportOffer[] = [
    { mimeType: "text/calendar", via: "type", extension: "ics", label: "Appointment" },
    ...defaultExportOffers
];

const PDF_FILE: ExportOffer[] = [
    { mimeType: "application/pdf", via: "type", extension: "pdf", label: "The original file" },
    ...defaultExportOffers
];

describe("mimeMatches", () => {
    it("matches an exact type", () => {
        expect(mimeMatches("image/png", "image/png")).toBe(true);
        expect(mimeMatches("image/png", "image/jpeg")).toBe(false);
    });

    it("matches a subtype wildcard, and not across types", () => {
        expect(mimeMatches("image/svg+xml", "image/*")).toBe(true);
        expect(mimeMatches("application/pdf", "image/*")).toBe(false);
    });

    it("matches everything against */*", () => {
        expect(mimeMatches("application/vnd.oasis.opendocument.text", "*/*")).toBe(true);
    });

    it("is case-insensitive, because MIME types are", () => {
        expect(mimeMatches("Image/PNG", "image/*")).toBe(true);
    });
});

describe("negotiateExport", () => {
    it("gives the type's own first choice to a destination that takes anything", () => {
        // Mail. An event goes out as an appointment the recipient's calendar can open, and mail never
        // learns what an event is.
        expect(negotiateExport(EVENT, ["*/*"])?.mimeType).toBe("text/calendar");
    });

    it("gives a destination the first offer it will actually take", () => {
        // Chat. The same event, no special case anywhere, and what arrives is something the room can
        // draw rather than a file the client would show as an unopenable download.
        expect(negotiateExport(EVENT, ["image/*", "application/pdf"])?.mimeType).toBe("application/pdf");
        expect(negotiateExport(EVENT, ["image/*"])?.mimeType).toBe("image/png");
    });

    it("keeps the type's order rather than the destination's", () => {
        // The order that decides is the one belonging to whoever knows what the container *is*. A
        // destination listing PNG first is saying what it can take, not what this thing should be.
        expect(negotiateExport(PDF_FILE, ["image/png", "application/pdf"])?.mimeType).toBe("application/pdf");
    });

    it("answers undefined when nothing on offer is acceptable", () => {
        expect(negotiateExport(EVENT, ["text/html"])).toBeUndefined();
    });

    it("skips an offer the destination refuses, even though a wildcard allowed it", () => {
        // The real case: RocketChat takes pictures and refuses exactly one kind of picture, because
        // an SVG is a document that can carry script. A diagram offers SVG first, `image/*` matches
        // it, and `rooms.upload` answered `400 error-invalid-file-type` — a wildcard cannot have a
        // hole in it, so the hole is a second list.
        const diagram: ExportOffer[] = [
            { mimeType: "image/svg+xml", via: "type", extension: "svg", label: "Vector drawing" },
            ...defaultExportOffers
        ];
        expect(negotiateExport(diagram, ["image/*", "application/pdf"])?.mimeType).toBe("image/svg+xml");
        expect(negotiateExport(diagram, ["image/*", "application/pdf"], ["image/svg+xml"])?.mimeType).toBe(
            "application/pdf"
        );
    });

    it("lets a rejection beat a wildcard, because a deny list that loses is not one", () => {
        expect(negotiateExport(EVENT, ["*/*"], ["text/calendar"])?.mimeType).toBe("application/pdf");
    });

    it("answers undefined when the deny list removes everything", () => {
        expect(negotiateExport(defaultExportOffers, ["*/*"], ["*/*"])).toBeUndefined();
    });

    it("distinguishes a file's own PDF from a printout of it", () => {
        // Both are `application/pdf` and only the type can say which it means, which is the whole
        // reason `via` is declared rather than inferred from the MIME type.
        expect(negotiateExport(PDF_FILE, ["*/*"])?.via).toBe("type");
        expect(negotiateExport(defaultExportOffers, ["*/*"])?.via).toBe("render");
    });
});

describe("exportFilename", () => {
    it("uses the offer's extension rather than anything derived from the type", () => {
        expect(exportFilename("Standup", EVENT[0]!)).toBe("Standup.ics");
    });

    it("takes out what a filename may not hold", () => {
        expect(exportFilename('Q3: profit/loss "final"', defaultExportOffers[1]!)).toBe("Q3- profit-loss -final-.png");
    });

    it("names an untitled container rather than producing a bare extension", () => {
        expect(exportFilename("", defaultExportOffers[0]!)).toBe("Attachment.pdf");
    });

    it("does not repeat an extension the title already carries", () => {
        // A `file` container's title *is* its file name, and the first PDF this pipeline ever
        // delivered as itself arrived called `probe.pdf.pdf`.
        expect(exportFilename("probe.pdf", PDF_FILE[0]!)).toBe("probe.pdf");
        expect(exportFilename("Probe.PDF", PDF_FILE[0]!)).toBe("Probe.PDF");
        // Only when it is the *whole* extension: a report about PDFs is still exported as one.
        expect(exportFilename("Notes on pdf", PDF_FILE[0]!)).toBe("Notes on pdf.pdf");
    });
});

describe("acceptableExport", () => {
    it("needs an accept and no reject", () => {
        expect(acceptableExport("image/png", ["image/*"])).toBe(true);
        expect(acceptableExport("image/png", ["image/*"], ["image/svg+xml"])).toBe(true);
        expect(acceptableExport("image/svg+xml", ["image/*"], ["image/svg+xml"])).toBe(false);
        expect(acceptableExport("text/calendar", ["image/*"])).toBe(false);
    });

    it("takes wildcards on either side", () => {
        expect(acceptableExport("image/svg+xml", ["*/*"], ["image/*"])).toBe(false);
    });
});
