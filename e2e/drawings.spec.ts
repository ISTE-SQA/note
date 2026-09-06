import { expect, test, type Browser, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    expandRow,
    resetLayout,
    revealRow,
    testsRoot,
    testsRootId
} from "./fixtures.js";

/**
 * Drawing together (§7.4, D14), in a real browser.
 *
 * The whole of what this file is about is a stroke that has **not been let go of yet**. A finished
 * one is the CRDT's business and is covered by the unit tests over `scene.ts`; an unfinished one is
 * deliberately not in the document at all — writing a growing points array once a frame is quadratic
 * in the log (ADR 0110) — so it travels on the `presence` channel instead, which is relayed and never
 * stored. Nothing below that seam can be tested without two browsers and a canvas.
 *
 * ## Why the assertions count pixels
 *
 * Excalidraw draws to a `<canvas>`, so there is no element to locate and no text to read: what is on
 * the other person's screen is only answerable by looking at what was painted. Counting the pixels
 * that are neither transparent nor background is the crudest measure that answers the question being
 * asked — *is the stroke there* — and it is stable across runs in a way a screenshot comparison is
 * not, because the stroke is drawn from the same points on both machines.
 *
 * Two canvases matter and they are not the same one. Excalidraw paints the element you are currently
 * dragging out on the **interactive** canvas and everything settled on the **static** one, so the
 * author's own static canvas is empty mid-stroke and proves nothing. Every measurement here is of the
 * *watcher's* static canvas, which is where a peer's work lands.
 *
 * **Counts are only comparable between windows that are looking at the same thing.** A window opening
 * a drawing that already has something in it fits the view to the content, so the same stroke is
 * painted at a different offset and covers a measurably different number of pixels — 3272 against
 * 3610 for one zigzag, with nothing else changed. That is why both windows here open the drawing
 * while it is still empty, and why a reload is not used to ask what the document holds however much
 * it looks like the obvious way to do it.
 */

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

function shown(page: Page) {
    return page.locator("[data-testid=layout-instance][data-visible]");
}

function staticCanvas(page: Page) {
    return shown(page).locator("canvas.excalidraw__canvas.static").first();
}

/** Painted pixels on the settled canvas. See the note above on why this is the oracle. */
async function ink(page: Page): Promise<number> {
    return staticCanvas(page).evaluate((canvas: HTMLCanvasElement) => {
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        let painted = 0;
        for (let at = 0; at < data.length; at += 4) {
            if (data[at + 3]! > 8) {
                painted += 1;
            }
        }
        return painted;
    });
}

async function openDrawing(page: Page, title: string): Promise<void> {
    await signIn(page);
    await expandRow(page, testsRoot);
    await revealRow(page, title);
    await page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first().click();
    await expect(staticCanvas(page)).toBeVisible({ timeout: 30_000 });
    // The one click on the canvas, made here while the **selection** tool is still the active one.
    // It is what puts the keyboard on the editor, and doing it later — inside `startStroke`, where it
    // used to be — draws a dot with the freehand tool instead, which is a stroke this file then has
    // to explain away.
    await shown(page)
        .locator("canvas.excalidraw__canvas.interactive")
        .first()
        .click({ position: { x: 400, y: 400 } });
    // The scene arrives with `initialData` and the editor settles a few frames later; measuring
    // through that is measuring the editor mounting rather than anything a peer did.
    await page.waitForTimeout(1_500);
}

/**
 * Draws a zigzag with the freehand tool and **leaves the pointer down**.
 *
 * `7` is Excalidraw's own shortcut for the draw tool. The pauses matter: `onChange` fires per pointer
 * move and the presence binding throttles, so a stroke made in one instant would be one frame and
 * would say nothing about whether the middle of a gesture travels.
 */
async function startStroke(page: Page, atX: number, atY: number): Promise<void> {
    const canvas = shown(page).locator("canvas.excalidraw__canvas.interactive").first();
    await page.keyboard.press("7");
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + atX, box.y + atY);
    await page.mouse.down();
    for (let step = 1; step <= 10; step += 1) {
        await page.mouse.move(box.x + atX + step * 25, box.y + atY + (step % 2 === 0 ? 40 : -40), { steps: 3 });
        await page.waitForTimeout(120);
    }
    await page.waitForTimeout(800);
}

test.describe("a drawing two people are in", () => {
    test("shows a stroke while it is being drawn, and leaves nothing behind if it is abandoned", async ({
        browser
    }: {
        browser: Browser;
    }) => {
        test.setTimeout(120_000);
        const admin = await adminApi();
        await resetLayout(admin);
        const title = `Drawn together ${Date.now()}`;
        const drawing = await createContainer(admin, await testsRootId(admin), "excalidraw", title);

        const author = await browser.newContext();
        const watcher = await browser.newContext();
        const authorPage = await author.newPage();
        const watcherPage = await watcher.newPage();

        try {
            await openDrawing(authorPage, title);
            await openDrawing(watcherPage, title);
            expect(await ink(watcherPage), "an empty drawing has nothing painted on it").toBe(0);

            /**
             * **The report this file exists for**: a stroke used to appear on the other screen only
             * when the mouse came up, because the only thing carrying it was the document and the
             * document is deliberately not told until the gesture ends.
             */
            await startStroke(authorPage, 300, 200);
            const midStroke = await ink(watcherPage);
            expect(midStroke, "the watcher should see the stroke while it is still being drawn").toBeGreaterThan(0);

            /**
             * And the handover is clean. The finished stroke arrives through the CRDT with the same
             * id as the borrowed copy, so the two could easily have been drawn on top of each other or
             * cancelled each other out; identical counts on both screens is what says neither happened.
             */
            await authorPage.mouse.up();
            await authorPage.waitForTimeout(2_000);
            const settled = await ink(authorPage);
            expect(settled).toBeGreaterThan(0);
            await expect.poll(async () => ink(watcherPage), { timeout: 15_000 }).toBe(settled);

            /**
             * **Undo here is this person's own history, and a peer's stroke was never in it.**
             *
             * The borrowed copy is put into the scene with `CaptureUpdateAction.NEVER`, and this is
             * what that is for. Without it the watcher's Ctrl-Z walks back through an edit they never
             * made — and worse than the surprise, a later step could restore a stale copy of somebody
             * else's stroke into a scene that no longer knows it is borrowed, at which point this
             * window would write it to the document as its own.
             */
            await watcherPage.keyboard.press("Control+z");
            await watcherPage.waitForTimeout(1_000);
            expect(await ink(watcherPage), "undo must not take back a stroke this person did not draw").toBe(settled);

            /**
             * A stroke nobody ever finished, and the two things that have to be true about it.
             *
             * The author's window goes away with the pointer still on the canvas. The **close** rather
             * than `setOffline`, and the difference is not cosmetic: cutting the network leaves the
             * socket open as far as the server is concerned, so nobody is told the peer has gone until
             * a timeout far longer than any test should wait, and the stroke sits there. Closing is
             * also what makes the second half of this assertion deterministic — nothing is written on
             * the way out, because the write that ends a stroke is debounced and the socket dies with
             * the page.
             *
             * Returning to exactly the count from before that stroke says both things at once: the
             * borrowed copy is off the canvas, and **nobody wrote it down**. A watcher that had
             * persisted somebody else's half-stroke would still be holding it here, because it would
             * be in the document and reconciliation would rightly keep it.
             */
            await startStroke(authorPage, 300, 500);
            await expect.poll(async () => ink(watcherPage), { timeout: 15_000 }).toBeGreaterThan(settled);
            await author.close();
            await expect.poll(async () => ink(watcherPage), { timeout: 20_000 }).toBe(settled);
        } finally {
            await author.close();
            await watcher.close();
            await admin.api.delete(`/api/containers/${drawing}`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            await admin.api.dispose();
        }
    });
});
