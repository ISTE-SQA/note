import { describe, expect, it } from "vitest";
import { officeFormat } from "../src/lib/config";

/**
 * Which files get the sandboxed Office viewer (ADR 0225), and which keep the download card.
 */
describe("officeFormat", () => {
    it("knows the three formats by their types", () => {
        expect(officeFormat("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe("docx");
        expect(officeFormat("application/vnd.openxmlformats-officedocument.presentationml.presentation")).toBe("pptx");
        expect(officeFormat("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("xlsx");
        expect(officeFormat("Application/VND.openxmlformats-officedocument.spreadsheetml.sheet; charset=binary")).toBe(
            "xlsx"
        );
    });

    /** A stranger's attachment is as often "bytes" with a name on the end. */
    it("falls back to the name when the type says nothing", () => {
        expect(officeFormat("application/octet-stream", "Quarterly.DOCX")).toBe("docx");
        expect(officeFormat("", "deck.pptx")).toBe("pptx");
    });

    it("leaves everything else to the card", () => {
        expect(officeFormat("application/msword", "old.doc")).toBeUndefined();
        expect(officeFormat("application/octet-stream", "archive.docx.zip")).toBeUndefined();
        expect(officeFormat("application/pdf", "paper.pdf")).toBeUndefined();
        expect(officeFormat("application/vnd.ms-excel.sheet.macroEnabled.12", "book.xlsm")).toBeUndefined();
    });
});
