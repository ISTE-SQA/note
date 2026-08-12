import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Logger } from "../logger.js";

/**
 * The §5 text projection of bytes (Note.md §3.6): what the search index tokenises for a file that is
 * not text to begin with.
 *
 * PDFs are parsed with `pdfjs-dist` rather than the `pdftotext` binary the spec names, so an instance
 * needs no system package and the same library parses a PDF here and in the file plugin's viewer
 * (ADR 0006). Images go through whatever `OCR_COMMAND` names, which is empty by default: tesseract is
 * a sidecar, and an instance without one indexes an image by its title rather than failing.
 *
 * Anything else is `unsupported`, which is a final answer rather than an error — a ZIP archive has no
 * text projection and never will, and retrying it every time the queue drains would be the bug.
 */

/** How long an OCR command may run before it is killed. Generous: a scanned page is slow. */
const ocrTimeoutMs = 120_000;
/** Largest stdout an OCR command may produce. Beyond this `execFile` kills it and rejects. */
const ocrMaxOutputBytes = 8 * 1024 * 1024;

const execFileAsync = promisify(execFile);

export interface Extraction {
    /** Never `failed`: a failure is thrown, so that the caller decides how to record and log it. */
    status: "ready" | "unsupported";
    text: string;
}

export async function extractText(
    bytes: Uint8Array,
    contentType: string,
    options: { ocrCommand: string; log: Logger }
): Promise<Extraction> {
    const mediaType = contentType.split(";")[0]!.trim().toLowerCase();

    if (mediaType === "application/pdf") {
        return { status: "ready", text: await extractPdf(bytes) };
    }
    if (mediaType.startsWith("image/") && options.ocrCommand.trim().length > 0) {
        return { status: "ready", text: await extractByOcr(bytes, mediaType, options.ocrCommand) };
    }
    options.log.debug({ contentType }, "no text extractor for this content type");
    return { status: "unsupported", text: "" };
}

/**
 * The legacy build is the one that runs outside a browser; the default entry point assumes DOM APIs
 * Node does not have. Imported lazily so a process that never meets a PDF never pays for loading it.
 */
async function extractPdf(bytes: Uint8Array): Promise<string> {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
        data: bytes,
        // None of this is needed for text, and each one is a way for a document nobody has vetted to
        // reach further than reading it should: no font faces, no system font lookups, no fetch for
        // standard font data. `verbosity` silences pdfjs's own console writes, which would otherwise
        // bypass the logger entirely.
        disableFontFace: true,
        useSystemFonts: false,
        useWorkerFetch: false,
        verbosity: 0
    });
    try {
        const doc = await task.promise;
        const pages: string[] = [];
        for (let number = 1; number <= doc.numPages; number += 1) {
            const page = await doc.getPage(number);
            let text = "";
            for (const item of (await page.getTextContent()).items) {
                // The other kind of item is a marked-content boundary, which carries no glyphs.
                if ("str" in item) {
                    text += item.hasEOL ? `${item.str}\n` : item.str;
                }
            }
            pages.push(text.trim());
            page.cleanup();
        }
        return pages
            .filter((page) => page.length > 0)
            .join("\n\n")
            .trim();
    } finally {
        // Destroying the task tears down the worker with it; a leaked one would keep the process alive.
        await task.destroy();
    }
}

/**
 * Runs the configured command over the bytes. The command is an operator's setting rather than user
 * input, but it still goes through `execFile` with an argument vector rather than a shell, so a
 * filename can never become a second command.
 */
async function extractByOcr(bytes: Uint8Array, mediaType: string, command: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "note-ocr-"));
    const file = join(directory, `image${extensionFor(mediaType)}`);
    try {
        await writeFile(file, bytes);
        const [program, ...args] = commandVector(command, file);
        const { stdout } = await execFileAsync(program!, args, {
            timeout: ocrTimeoutMs,
            maxBuffer: ocrMaxOutputBytes,
            encoding: "utf8"
        });
        return stdout.trim();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Splits `OCR_COMMAND` into a program and its arguments, substituting the file path for `{}`. A
 * command that never mentions `{}` gets the path appended, because that is what every OCR binary
 * worth configuring expects anyway and silently reading nothing would be worse.
 */
function commandVector(command: string, file: string): string[] {
    const tokens = command
        .trim()
        .split(/\s+/)
        .filter((token) => token.length > 0);
    if (!tokens.some((token) => token.includes("{}"))) {
        return [...tokens, file];
    }
    return tokens.map((token) => token.replaceAll("{}", file));
}

/** OCR tools sniff content, but several of them decide on the extension first. */
function extensionFor(mediaType: string): string {
    const subtype = mediaType.slice("image/".length);
    switch (subtype) {
        case "jpeg":
            return ".jpg";
        case "svg+xml":
            return ".svg";
        default:
            return /^[a-z0-9]{1,8}$/.test(subtype) ? `.${subtype}` : ".bin";
    }
}
