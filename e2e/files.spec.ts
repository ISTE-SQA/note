import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    pluginOrigin,
    revealRow,
    testsRoot,
    testsRootId,
    type Admin
} from "./fixtures.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Milestone 4's acceptance criterion, whole: *upload a PDF, see it, find its text through search, and
 * export a document containing that PDF to PDF from a background job with no browser open.*
 *
 * Every part of that sentence is load-bearing, so nothing here is faked:
 *
 * - the upload is a real browser computing a real SHA-256 and PUTting real bytes to the platform,
 *   which hashes them on their way into rustfs and refuses them if the digest does not match what was
 *   promised (ADR 0005, ADR 0007);
 * - the text comes out of the PDF on the server, with no browser involved;
 * - the search runs through the palette, over the index, filtered by the ACL;
 * - and the export is rendered by the render service's own Chromium, in its own process, from a queue.
 *
 * The fixture is a hand-written 730-byte PDF carrying the word `zibblefrump`, which exists so that a
 * search assertion cannot pass by accident.
 */

const fixtureBytes = readFileSync(fileURLToPath(new URL("./fixtures/sample.pdf", import.meta.url)));

/**
 * The fixture under a name unique to this run.
 *
 * The bytes are always the same, which is the point: the second upload of them takes the
 * deduplicating path (ADR 0005) and never touches the bucket at all. The *name* has to differ,
 * because attaching a file renames its container — so a fixed name would leave every test's container
 * called `sample.pdf` and no assertion able to tell them apart.
 */
function upload(name: string) {
    return { name, mimeType: "application/pdf", buffer: fixtureBytes };
}

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    // The shell, not a URL: a restored view group rewrites the address to `/c/<id>` for whatever tab
    // it puts in front of you, so waiting for the rail is what "we are in the shell" means now.
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

/** Creates a container of any type inside the suite's fixture directory, and returns its id. */
async function seed(admin: Admin, type: string, title: string): Promise<{ id: string }> {
    return { id: await createContainer(admin, await testsRootId(admin), type, title) };
}

/**
 * Opens the fixture directory and waits for one of this test's containers to appear in it.
 *
 * Everything the suite makes lives in `Tests` rather than at the top level, so the row a test wants
 * to click is one chevron down — and the sidebar fetches that level only when it is opened.
 */
async function openFixtures(page: Page, expected: string): Promise<void> {
    // See `shell.spec.ts`: the tree is a virtual list, so a row above the window is not in the DOM.
    await revealRow(page, testsRoot);
    await row(page, testsRoot).getByRole("button").first().click();
    // The level `Tests` just opened can be longer than the tree's window, and opening it scrolled
    // nothing — so the row this caller is waiting for may not be in the DOM at all.
    await revealRow(page, expected);
    await expect(row(page, expected)).toBeVisible();
}

test.describe("files, search and export", () => {
    test.beforeAll(async () => {
        const { api, token } = await adminApi();
        for (const name of ["file", "document"]) {
            const response = await api.post("/api/plugins", {
                headers: { authorization: `Bearer ${token}` },
                data: { url: `${pluginOrigin}/${name}` }
            });
            expect(response.ok(), `installing the ${name} plugin returned ${response.status()}`).toBeTruthy();
        }
        await api.dispose();
    });

    test("uploads a PDF from the browser and renders it", async ({ page }) => {
        const { api, token } = await adminApi();
        const title = `Report ${Date.now()}.pdf`;
        await seed({ api, token }, "file", title);
        await api.dispose();

        await signIn(page);
        await openFixtures(page, title);
        await row(page, title).click();

        // Nothing is attached yet, so the container shows its drop zone.
        await expect(page.getByTestId("file-dropzone")).toBeVisible({ timeout: 15_000 });
        await page.getByTestId("file-input").setInputFiles(upload(title));

        // The viewer replacing the drop zone means the whole of ADR 0005 happened: the browser hashed
        // the bytes, PUT them to this origin, and the platform hashed them again on their way into the
        // bucket and agreed the digest was the one it had been promised (ADR 0007).
        await expect(page.getByTestId("file-viewer")).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId("file-pdf")).toBeVisible();
        // pdf.js paints into a canvas, so "it rendered" is a canvas with a non-zero area.
        const canvas = page.getByTestId("file-pdf").locator("canvas").first();
        await expect(canvas).toBeVisible();
        expect((await canvas.boundingBox())?.width ?? 0).toBeGreaterThan(50);

        // The download link is an ordinary `<a href>` on this origin, and what makes that work is the
        // media cookie (ADR 0007): this request carries the browser's cookies and no `Authorization`
        // header at all, exactly as a click would.
        const href = await page.getByTestId("file-download").getAttribute("href");
        expect(href).toMatch(/^\/api\/blobs\/[0-9a-f-]+\/content\?/);
        const downloaded = await page.request.get(`${new URL(page.url()).origin}${href}`);
        expect(downloaded.status()).toBe(200);
        expect(downloaded.headers()["content-disposition"]).toContain("attachment");
        expect((await downloaded.body()).subarray(0, 5).toString("latin1")).toBe("%PDF-");
    });

    test("finds the text inside the uploaded PDF", async ({ page }) => {
        const { api, token } = await adminApi();
        const title = `Searchable ${Date.now()}.pdf`;
        const container = await seed({ api, token }, "file", title);

        await signIn(page);
        await openFixtures(page, title);
        await row(page, title).click();
        await page.getByTestId("file-input").setInputFiles(upload(title));
        await expect(page.getByTestId("file-viewer")).toBeVisible({ timeout: 30_000 });

        // Extraction and indexing are both background jobs, so the query is retried rather than
        // slept on. `zibblefrump` appears nowhere but inside those bytes: finding it means the server
        // parsed the PDF itself, with no browser in the loop (Note.md §3.6).
        await expect(async () => {
            const response = await api.get("/api/search?q=zibblefrump", {
                headers: { authorization: `Bearer ${token}` }
            });
            expect(response.ok()).toBeTruthy();
            const { hits } = (await response.json()) as { hits: { containerId: string }[] };
            expect(hits.map((hit) => hit.containerId)).toContain(container.id);
        }).toPass({ timeout: 45_000, intervals: [500, 1000, 2000] });

        await api.dispose();

        // And the same query through the UI the user actually has: the palette, on the capture phase.
        await page.keyboard.press("ControlOrMeta+k");
        await expect(page.getByTestId("search-palette-input")).toBeVisible();
        await page.getByTestId("search-palette-input").fill("zibblefrump");
        await expect(page.getByTestId("search-hit").filter({ hasText: title })).toBeVisible({ timeout: 15_000 });
    });

    test("exports a document to PDF from a background job with no browser open", async ({ browser }) => {
        const { api, token } = await adminApi();
        const headers = { authorization: `Bearer ${token}` };

        const fileTitle = `Embedded ${Date.now()}.pdf`;
        const documentTitle = `Export ${Date.now()}`;
        const file = await seed({ api, token }, "file", fileTitle);
        const document = await seed({ api, token }, "document", documentTitle);

        // The document's body is written the only way a document is ever written: by a person typing
        // into it, through the CRDT. `!embed[<id>]` is the dialect's embed (ADR 0001), so this really
        // is a document containing the PDF.
        const authoring = await browser.newContext();
        const page = await authoring.newPage();
        await signIn(page);
        await openFixtures(page, fileTitle);

        await row(page, fileTitle).click();
        await expect(page.getByTestId("file-dropzone")).toBeVisible({ timeout: 15_000 });
        await page.getByTestId("file-input").setInputFiles(upload(fileTitle));
        await expect(page.getByTestId("file-viewer")).toBeVisible({ timeout: 30_000 });

        await row(page, documentTitle).click();
        await expect(page.getByTestId("document-view")).toBeVisible({ timeout: 15_000 });
        const editor = page.locator("[data-slot=note-editor] .cm-content");
        await editor.locator(".cm-line").first().click();
        await page.keyboard.type(`# Quarterly\n\nThe attachment:\n\n!embed[${file.id}]\n`);
        // The embed has mounted, so the source has reached the server and settled there too.
        await expect(page.locator("[data-note-embed]").first()).toBeVisible({ timeout: 20_000 });

        // **Everything above is setup.** The browser is now gone, and what follows is the milestone's
        // actual claim: an export runs to completion with nobody watching (Note.md D13).
        await authoring.close();

        const queued = await api.post(`/api/containers/${document.id}/export`, {
            headers,
            data: { mimeType: "application/pdf" }
        });
        expect(queued.status(), "an export request is accepted, not performed").toBe(202);
        const job = (await queued.json()) as { id: string; status: string };
        expect(job.status).toBe("queued");

        // The render service is a separate process holding its own Chromium (ADR 0006). Nothing in
        // this test opens a browser: the job is collected, rendered and reported entirely without one.
        let finished: { status: string; blobId: string | null; error: string | null } = {
            status: "queued",
            blobId: null,
            error: null
        };
        await expect(async () => {
            const response = await api.get(`/api/exports/${job.id}`, { headers });
            expect(response.ok()).toBeTruthy();
            finished = (await response.json()) as typeof finished;
            expect(["done", "failed"]).toContain(finished.status);
        }).toPass({ timeout: 90_000, intervals: [1000, 2000, 3000] });

        expect(finished.error, "the render must not have failed").toBeNull();
        expect(finished.status).toBe("done");
        expect(finished.blobId).not.toBeNull();

        // And the bytes are a PDF, streamed out of the platform — there is no other way to reach
        // them, and nothing in this test ever learns that object storage exists (ADR 0007).
        const bytes = await api.get(`/api/blobs/${finished.blobId}/content?containerId=${document.id}`, { headers });
        expect(bytes.ok()).toBeTruthy();
        expect(bytes.headers()["content-type"]).toBe("application/pdf");
        expect((await bytes.body()).subarray(0, 5).toString("latin1")).toBe("%PDF-");

        await api.dispose();
    });
    /**
     * The reader answers the shell's find panel (ADR 0059, phase 2b).
     *
     * It used to bind `Ctrl+F` itself and draw its own bar, which was the last exemption in
     * `lib/shell-bindings.ts`. What only the reader can do is still the reader's — extracting the text
     * of pages pdf.js has not drawn, and boxing the hit over the text layer — but the chord, the input
     * and the list are the shell's, and the same in every container.
     */
    test("answers the shell's find panel from inside the PDF, and boxes the hit", async ({ page }) => {
        const { api, token } = await adminApi();
        const title = `Findable ${Date.now()}.pdf`;
        await seed({ api, token }, "file", title);
        await api.dispose();

        await signIn(page);
        await openFixtures(page, title);
        await row(page, title).click();
        await page.getByTestId("file-input").setInputFiles(upload(title));
        await expect(page.getByTestId("file-viewer")).toBeVisible({ timeout: 30_000 });

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        // The reader's own find bar is gone; there is one find bar in the product now.
        await expect(page.getByTestId("file-pdf-search-toggle")).toHaveCount(0);

        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await expect(panel).toBeVisible();
        await panel.getByTestId("container-search-input").fill("zibblefrump");

        // The reader answered, not the index — which holds one row per container and could only say
        // that this file matched, once, with no page and nothing to draw a box on.
        await expect(panel).toHaveAttribute("data-source", "plugin", { timeout: 30_000 });
        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(1);
        await expect(hits.first()).toContainText("Page 1");

        const tabsBefore = await page.getByTestId("layout-tab").count();
        await hits.first().click();

        // Revealed in place: the box is on the word, and no second copy of the file was opened.
        await expect(page.getByTestId("layout-tab")).toHaveCount(tabsBefore);
        await expect(live.locator("mark").first()).toBeVisible({ timeout: 10_000 });

        // A term that is not in it says so plainly — this PDF has a text layer, so the scan wording
        // would be the wrong sentence.
        await panel.getByTestId("container-search-input").fill("qqzzxxnothing");
        await expect(panel.getByTestId("container-search-empty")).toHaveText("Nothing here matches.");
    });
});
