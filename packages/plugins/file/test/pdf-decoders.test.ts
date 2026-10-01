import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { openPdf } from "../src/lib/pdf";

/**
 * The images a scanner writes, decoded.
 *
 * pdf.js decodes JBIG2 and CCITT fax images with `jbig2.wasm`, which it fetches on first use, and
 * `src/lib/pdf.ts` is what hands it the bytes. Without that, pdf.js drops the image with "ignoring
 * XObject: Jbig2Error: JBig2 failed to initialize" and the page is drawn without it: a scanned
 * letter opened as blank pages.
 *
 * A fax stream is the one of the two simple enough to write by hand, and it takes the same path, so
 * that is the fixture: a 64×16 picture with a black band down the middle, Group 4 coded.
 */

const WIDTH = 64;
const HEIGHT = 16;

/** Every row black from column 16 to 47, white elsewhere, as CCITT Group 4 bits. */
function bandAsGroup4(): Uint8Array {
    // The first row is coded against an imaginary white line: horizontal mode (`001`), a white run of
    // 16 (`101010`) and a black run of 32 (`000001101010`), then V0 to the end of the line. Each row
    // after it changes colour exactly where the one above did — three V0 codes.
    let bits = "001" + "101010" + "000001101010" + "1";
    for (let row = 1; row < HEIGHT; row++) {
        bits += "111";
    }
    bits += "000000000001".repeat(2); // EOFB
    bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, "0");
    const bytes = new Uint8Array(bits.length / 8);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
    }
    return bytes;
}

/** A one-page PDF that draws one fax-coded image, with a correct cross-reference table. */
function faxPdf(): Uint8Array {
    const image = bandAsGroup4();
    const content = "q 128 0 0 32 10 10 cm /Im0 Do Q";
    const latin1 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
    const objects: Uint8Array[][] = [
        [latin1("<< /Type /Catalog /Pages 2 0 R >>")],
        [latin1("<< /Type /Pages /Kids [3 0 R] /Count 1 >>")],
        [
            latin1(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 60] " +
                    "/Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>"
            )
        ],
        [latin1(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`)],
        [
            latin1(
                `<< /Type /XObject /Subtype /Image /Width ${WIDTH} /Height ${HEIGHT} ` +
                    "/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode " +
                    `/DecodeParms << /K -1 /Columns ${WIDTH} /Rows ${HEIGHT} >> /Length ${image.length} >>\nstream\n`
            ),
            image,
            latin1("\nendstream")
        ]
    ];

    const parts: Uint8Array[] = [latin1("%PDF-1.4\n")];
    let length = parts[0]!.length;
    const offsets: number[] = [];
    objects.forEach((chunks, index) => {
        offsets.push(length);
        for (const chunk of [latin1(`${index + 1} 0 obj\n`), ...chunks, latin1("\nendobj\n")]) {
            parts.push(chunk);
            length += chunk.length;
        }
    });
    const xref =
        `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
        offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
    parts.push(latin1(xref));

    const pdf = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        pdf.set(part, at);
        at += part.length;
    }
    return pdf;
}

const wasmDir = join(dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")), "wasm");

describe("the images a scanner writes", () => {
    const fetched: string[] = [];

    beforeEach(() => {
        fetched.length = 0;
        // Node cannot fetch the dev server's URL for a `?url` import, so the request is answered from
        // the package by file name — which is all that is under test: that the viewer asks for the
        // decoder at all, and that pdf.js accepts what it is given.
        vi.stubGlobal("fetch", async (url: string | URL) => {
            const name = basename(new URL(String(url), "file:///").pathname);
            fetched.push(name);
            return new Response(await readFile(join(wasmDir, name)));
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("decodes a fax-coded image instead of dropping it", async () => {
        const pdf = await openPdf(faxPdf().buffer as ArrayBuffer);
        const page = await pdf.getPage(1);
        const ops = await page.getOperatorList();

        expect(fetched).toEqual(["jbig2.wasm"]);
        const painted = ops.fnArray.indexOf(OPS.paintImageXObject);
        expect(painted, "the image was ignored rather than drawn").toBeGreaterThan(-1);

        const id = ops.argsArray[painted]![0] as string;
        const image = await new Promise<{ width: number; height: number; data: Uint8ClampedArray }>((resolve) =>
            page.objs.get(id, resolve)
        );
        expect([image.width, image.height]).toEqual([WIDTH, HEIGHT]);
        // One bit per pixel, rows packed to whole bytes, and in DeviceGray a set bit is white.
        const white = (x: number, y: number) => ((image.data[(y * WIDTH + x) >> 3]! >> (7 - (x & 7))) & 1) === 1;
        for (const y of [0, 8, HEIGHT - 1]) {
            expect([white(4, y), white(32, y), white(60, y)], `row ${y}`).toEqual([true, false, true]);
        }
        await pdf.loadingTask.destroy();
    });
});
