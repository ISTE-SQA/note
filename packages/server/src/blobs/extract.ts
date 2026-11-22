import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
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

/** How long a PDF parse may run before its thread is terminated. The same allowance OCR gets. */
const pdfTimeoutMs = 120_000;
/**
 * The parse thread's heap ceiling. Past it the thread dies with `ERR_WORKER_OUT_OF_MEMORY` and the blob
 * is recorded as `failed`, where on the main thread the same document would take the pod with it.
 * Input is at most `EXTRACT_MAX_BYTES` (64 MiB) and an ordinary PDF of that size parses well inside it.
 */
const pdfHeapMb = 512;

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

/** The text of a file's bytes, by media type — or `unsupported` for a type with no extractor. Throws on failure. */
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
 * Parses the PDF on a worker thread (`pdf-worker.ts`), one per file, so the API's event loop keeps
 * answering while it runs and a hostile document meets a heap ceiling and a deadline rather than the
 * whole process's memory and all the time in the world. A thread costs a few tens of milliseconds to
 * start, which is nothing beside a parse on a queue nobody is waiting on.
 */
async function extractPdf(bytes: Uint8Array): Promise<string> {
    // `.ts` beside the source under tsx and vitest, `.js` in `dist` — whichever this module is.
    const script = new URL(`./pdf-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
    const worker = new Worker(script, {
        // Copied, not transferred: the caller still owns its bytes.
        workerData: bytes,
        resourceLimits: { maxOldGenerationSizeMb: pdfHeapMb }
    });
    try {
        return await new Promise<string>((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error("PDF text extraction timed out")), pdfTimeoutMs);
            worker.once("message", (text: string) => {
                clearTimeout(deadline);
                resolve(text);
            });
            worker.once("error", (error) => {
                clearTimeout(deadline);
                reject(error);
            });
            worker.once("exit", (code) => {
                clearTimeout(deadline);
                reject(new Error(`PDF text extraction exited with code ${code} before answering`));
            });
        });
    } finally {
        await worker.terminate();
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
