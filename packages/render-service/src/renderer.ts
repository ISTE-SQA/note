import { chromium, type Browser } from "playwright";
import type { Config } from "./config.js";
import { safeUrl, type Logger } from "./logger.js";
import type { RenderJobDetails } from "./platform.js";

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
export class Renderer {
    private browser: Browser | undefined;
    private launching: Promise<Browser> | undefined;

    constructor(
        private readonly config: Config,
        private readonly log: Logger
    ) {}

    async render(details: RenderJobDetails): Promise<Uint8Array> {
        if (details.format === "svg") {
            // Chromium cannot emit SVG: it rasterises (screenshot) or paginates (pdf), and there is
            // no third option. Extracting an inline `<svg>` from the DOM was the alternative, and it
            // is not viable here — every plugin renders inside a shadow root, so "the page's one
            // svg" is not reachable by a document query and would need a shadow-piercing walk that
            // guesses which element is the drawing. The format stays in the protocol for the diagram
            // plugins of Milestone 7, which will produce their own SVG through a container-type
            // method rather than through a browser; until one exists this is an honest refusal
            // rather than a picture of a drawing pretending to be one.
            throw new RenderRefusal("SVG export is not available yet: no installed container type can produce one.");
        }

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

        try {
            const response = await page.goto(details.url, {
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
            const refusal = await Promise.race([
                page
                    .waitForSelector('[data-export-ready="true"]', {
                        state: "attached",
                        timeout: this.config.RENDER_TIMEOUT_MS
                    })
                    .then(() => undefined),
                page
                    .waitForSelector("[data-export-error]", {
                        state: "attached",
                        timeout: this.config.RENDER_TIMEOUT_MS
                    })
                    .then(async (handle) => (await handle.getAttribute("data-export-error")) ?? "unknown")
            ]);
            if (refusal !== undefined) {
                // The page has decided; a second attempt would ask the same question again.
                throw new RenderRefusal(refusal);
            }

            if (details.format === "png") {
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

            // `screen`, not `print`. What the export page shows *is* the exportable projection —
            // laid out at a page-like width with a white background — and emulating print media here
            // would hand the plugin's stylesheet a second, untested layout to be wrong in.
            await page.emulateMedia({ media: "screen" });
            return await page.pdf({
                format: this.config.RENDER_PAGE_FORMAT,
                printBackground: true,
                margin: { top: "16mm", bottom: "16mm", left: "14mm", right: "14mm" }
            });
        } catch (error) {
            if (error instanceof RenderRefusal) {
                throw error;
            }
            this.log.warn({ jobId: details.jobId, url: safeUrl(details.url), err: error }, "a render failed");
            throw error;
        } finally {
            // The context, not the browser: closing it disposes the page, its storage and the token
            // that was in its URL.
            await context.close().catch(() => undefined);
        }
    }

    async close(): Promise<void> {
        const browser = this.browser;
        this.browser = undefined;
        this.launching = undefined;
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
