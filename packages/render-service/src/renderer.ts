import { chromium, type Browser, type Page } from "playwright";
import type { Config } from "./config.js";
import { safeUrl, type Logger } from "./logger.js";
import { PDF, PNG, type RenderJobDetails } from "./platform.js";
import { pageUrl } from "./shell-proxy.js";

/**
 * The browser (D13, ADR 0006). One Chromium for the life of the process — launching one costs the
 * better part of a second and a couple of hundred megabytes, and this service exists precisely so
 * that nothing else in the system has to pay that — and one **browser context per job**, which is
 * what keeps one render's token, storage and service workers out of the next render's page.
 *
 * The page it loads is the platform's own `/export/:id` shell: it authenticates with the render
 * token, loads the plugin registry, mounts the container's exportable projection (§5) and sets
 * `data-export-ready="true"` when that projection says it is finished. Waiting for that attribute
 * rather than for a timeout or a network-idle heuristic is the whole synchronisation story — a
 * document that fetches its CRDT over a WebSocket has no "load" event worth the name.
 */
/**
 * The tallest page a fitted PDF is given: 200 inches, the largest page PDF readers agree to open
 * (Acrobat's limit, 14 400 pt). A table taller than that continues on further pages of the same size,
 * which is Chromium's own pagination and the right answer for a thousand rows.
 */
const maxPageHeightPx = 200 * 96;

/**
 * Whether the export page is ready, or the reason it says it never will be — whichever it sets
 * first. Undefined means ready.
 */
function readiness(page: Page, timeoutMs: number): Promise<string | undefined> {
    return Promise.race([
        page
            .waitForSelector('[data-export-ready="true"]', {
                state: "attached",
                timeout: timeoutMs
            })
            .then(() => undefined),
        page
            .waitForSelector("[data-export-error]", {
                state: "attached",
                timeout: timeoutMs
            })
            .then(async (handle) => (await handle.getAttribute("data-export-error")) ?? "unknown")
    ]);
}

/** Renders an export page to the file the job asked for, in one shared headless Chromium. */
export class Renderer {
    private browser: Browser | undefined;
    private launching: Promise<Browser> | undefined;

    constructor(
        private readonly config: Config,
        private readonly log: Logger,
        /** The loopback {@link ShellProxy} origin to load pages from instead of the job's own (ADR 0006). */
        private readonly pageOrigin?: string
    ) {}

    async render(details: RenderJobDetails): Promise<Uint8Array> {
        const browser = await this.chromium();
        const context = await browser.newContext({
            viewport: { width: this.config.RENDER_VIEWPORT_WIDTH, height: 1600 },
            // Twice the pixels for a screenshot that will be looked at rather than printed.
            deviceScaleFactor: 2,
            // Deterministic: the export page is a sheet of paper, and the shell's theme follows the
            // system preference when nobody has chosen one. A render must not depend on what the
            // machine it happens to run on prefers.
            colorScheme: "light",
            // The export page is served by the platform and holds a bearer token; there is nothing
            // here for a service worker to do except make one render's cache visible to the next.
            serviceWorkers: "block"
        });
        const page = await context.newPage();
        page.setDefaultTimeout(this.config.RENDER_TIMEOUT_MS);

        // A plugin that throws during its export render is the most likely cause of a job that hangs
        // until the timeout, and this is the only place the reason is visible at all.
        page.on("pageerror", (error) => {
            this.log.warn({ jobId: details.jobId, err: error }, "the export page raised an error");
        });

        const url = this.pageOrigin ? pageUrl(details.url, this.pageOrigin) : details.url;
        try {
            const response = await page.goto(url, {
                waitUntil: "domcontentloaded",
                timeout: this.config.RENDER_TIMEOUT_MS
            });
            if (response && !response.ok()) {
                throw new Error(`the export page answered ${response.status()}`);
            }

            // The page's own signal, set only once the mounted projection has signalled its own —
            // raced against the page's way of saying it never will. Without the second half every
            // "no plugin provides this container type" would arrive as a timeout with no reason in
            // it. `Promise.race` handles both rejections itself, so the loser cannot go unhandled.
            const refusal = await readiness(page, this.config.RENDER_TIMEOUT_MS);
            if (refusal !== undefined) {
                // The page has decided; a second attempt would ask the same question again.
                throw new RenderRefusal(refusal);
            }

            return await this.fileOf(page, details);
        } catch (error) {
            if (error instanceof RenderRefusal) {
                throw error;
            }
            this.log.warn({ jobId: details.jobId, url: safeUrl(url), err: error }, "a render failed");
            throw error;
        } finally {
            // The context, not the browser: closing it disposes the page, its storage and the token
            // that was in its URL.
            await context.close().catch(() => undefined);
        }
    }

    /**
     * The file a ready export page stands for: the bytes it made itself when it made them, otherwise a
     * PNG or PDF of it. Any other format the page did not make is a {@link RenderRefusal}.
     */
    private async fileOf(page: Page, details: RenderJobDetails): Promise<Uint8Array> {
        // **The page may have made the file itself** (§5.2). An event is an iCalendar object and
        // a diagram is an SVG; neither is a picture of a view, and photographing one produced a
        // plausible file that was not a copy of the thing. When the container type answered for
        // its own format, the bytes are already in the page and this service's whole job is to
        // carry them — which is why a format nobody here has heard of needs no code here.
        //
        // Base64 rather than a `Uint8Array`: what crosses this boundary goes through Playwright's
        // structured serialisation, and a megabyte as an array of numbers is a megabyte of
        // JSON-encoded integers.
        const produced = await page.evaluate(() => (window as { noteExportBytes?: string }).noteExportBytes);
        if (produced !== undefined) {
            return Buffer.from(produced, "base64");
        }

        if (details.mimeType === PNG) {
            // The **content**, not the page it is laid out on. `fullPage` photographs the sheet
            // of paper: a viewport-tall white rectangle with a paragraph at the top of it and a
            // margin either side, which is what a chat message carrying an exported note actually
            // looked like — a picture of nothing with some text in the corner. The element is the
            // exportable projection itself, so what comes back is as tall as what it says.
            const content = page.locator(".note-export-page");
            if ((await content.count()) > 0) {
                return await content.screenshot({ type: "png" });
            }
            return await page.screenshot({ type: "png", fullPage: true });
        }

        if (details.mimeType !== PDF) {
            // The page said it was ready and produced nothing, for a type this service cannot
            // make. Deterministic — the same container will answer the same way next time — so
            // it is a refusal with the reason in it rather than two more attempts and a timeout.
            throw new RenderRefusal(
                `Nothing can produce ${details.mimeType} for this container: its type offered the format and then rendered a page instead of the file.`
            );
        }

        return await this.printPdf(page);
    }

    /**
     * The page as a PDF, on screen media: on a page cut to the projection when it has a size of its
     * own, and otherwise on the configured format with the house margins.
     */
    private async printPdf(page: Page): Promise<Buffer> {
        // `screen`, not `print`. What the export page shows *is* the exportable projection —
        // laid out at a page-like width with a white background — and emulating print media here
        // would hand the plugin's stylesheet a second, untested layout to be wrong in.
        await page.emulateMedia({ media: "screen" });

        // A projection with a size of its own (`data-export-page="fit"`, `ExportView.vue`) is
        // printed on a page cut to it. Its padding is the margin, so the page adds none.
        const fitted = page.locator('.note-export[data-export-page="fit"] .note-export-page');
        const box = (await fitted.count()) > 0 ? await fitted.boundingBox() : null;
        if (box) {
            return await page.pdf({
                // Rounded up: a page a fraction of a pixel shorter than its content breaks the
                // last line onto a second page.
                width: `${Math.ceil(box.width) + 1}px`,
                height: `${Math.min(Math.ceil(box.height) + 1, maxPageHeightPx)}px`,
                printBackground: true,
                margin: { top: "0", bottom: "0", left: "0", right: "0" }
            });
        }

        return await page.pdf({
            format: this.config.RENDER_PAGE_FORMAT,
            printBackground: true,
            margin: { top: "16mm", bottom: "16mm", left: "14mm", right: "14mm" }
        });
    }

    async close(): Promise<void> {
        const browser = this.browser;
        this.browser = undefined;
        this.launching = undefined;
        // best-effort: at shutdown a Chromium that already crashed or disconnected has nothing left to close
        await browser?.close().catch(() => undefined);
    }

    /**
     * The single browser, launched on first use and relaunched if it has gone away. A Chromium that
     * crashes must not take the worker with it: the next job pays for a launch and carries on.
     */
    private async chromium(): Promise<Browser> {
        if (this.browser?.isConnected()) {
            return this.browser;
        }
        this.launching ??= (async () => {
            this.log.info("launching Chromium");
            const browser = await chromium.launch({
                args: this.config.RENDER_NO_SANDBOX ? ["--no-sandbox", "--disable-dev-shm-usage"] : []
            });
            this.browser = browser;
            return browser;
        })().finally(() => {
            this.launching = undefined;
        });
        return this.launching;
    }
}

/**
 * A render this service will not attempt, as opposed to one it attempted and lost. The distinction is
 * the retry: a refusal is deterministic, so trying it twice more only delays the failure the person
 * who asked is waiting to be told about.
 */
export class RenderRefusal extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RenderRefusal";
    }
}
