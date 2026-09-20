import { expect, test, type Page, type Locator } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    pluginOrigin,
    testsRootId,
    writeMarkdown,
    type Admin
} from "./fixtures.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * **A picture pasted into a page is a picture, not a file in a box** (§7.1).
 *
 * Every other embed in the product is a window onto something with a life of its own, and the card
 * around it — a border, a caption naming it and where it lives — is what says so. A screenshot pasted
 * into a document is not that: it was made by the gesture that put it there, it is filed under the
 * page, and it appears nowhere else. So it is drawn as itself, sized to itself, with the handles a
 * picture wants and nothing else.
 *
 * The same file embedded on a **second** page *is* a window onto something elsewhere, and gets the
 * card back. That pair is the whole of what this file is about, because the property that separates
 * them is where the container is filed rather than what it is (`ContainerTypeImpl.embedShape`).
 */

const picture = readFileSync(fileURLToPath(new URL("./fixtures/picture.png", import.meta.url))).toString("base64");

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

async function seedDocument(admin: Admin, title: string, text?: string): Promise<string> {
    const id = await createContainer(admin, await testsRootId(admin), "document", title);
    if (text !== undefined) {
        await writeMarkdown(admin, id, text);
    }
    return id;
}

/**
 * Pastes a PNG where the caret is, as a screenshot on the clipboard does.
 *
 * A synthetic `paste` carrying a `File` and no text, which is exactly the clipboard the editor's own
 * rule is written for (`containers.ts`, `filePaste`): text on the clipboard wins, and a screenshot has
 * none. Playwright cannot put bytes on the system clipboard, and going through the file input instead
 * would test a different door from the one this is about.
 */
async function pasteAPicture(content: Locator): Promise<void> {
    await content.evaluate((element, data) => {
        const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], "image.png", { type: "image/png" }));
        element.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true })
        );
    }, picture);
}

test.describe("a picture in a page", () => {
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

    test("is drawn as itself here and as a card where it does not live", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const here = await seedDocument(admin, `Pasted here ${stamp}`);
        const elsewhere = await seedDocument(admin, `Quoted there ${stamp}`);

        await signIn(page);
        await page.goto(`/c/${here}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.type("Before the picture.");
        await page.keyboard.press("Enter");
        await pasteAPicture(content);

        const shown = page.getByTestId("file-image").first();
        await expect(shown).toBeVisible({ timeout: 30_000 });
        const card = page.locator(".cm-note-embed-block > .cm-note-embed").first();

        // No card, no caption strip, and the box is the picture rather than the column it is in.
        await expect(card).toHaveAttribute("data-note-embed-chrome", "none");
        await expect(card).toHaveAttribute("data-note-embed-size", "natural");
        await expect(card).toHaveAttribute("data-note-embed-aspect", "");
        await expect(card.locator(".note-embedded-head")).toHaveCount(0);
        expect(Math.round((await card.boundingBox())!.width)).toBe(320);

        // Hovering it puts up the two controls a picture keeps: the ⋯ and the corner handle.
        await shown.hover();
        await expect(page.locator(".cm-note-embed-menu").first()).toBeVisible();
        const corner = page.locator(".cm-note-size-grip-corner").first();
        await expect(corner).toBeVisible();

        // Dragging the corner resizes it in both directions at once, and keeps its proportions.
        const before = (await shown.boundingBox())!;
        const handle = (await corner.boundingBox())!;
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
        await page.mouse.down();
        await page.mouse.move(handle.x - 80, handle.y - 45, { steps: 12 });
        await page.mouse.up();
        await expect
            .poll(async () => Math.round((await shown.boundingBox())!.width), { timeout: 10_000 })
            .toBeLessThan(before.width - 40);
        const after = (await shown.boundingBox())!;
        expect(after.height).toBeLessThan(before.height - 20);
        expect(after.width / after.height).toBeCloseTo(before.width / before.height, 1);

        // And the width is written into the document, which is what makes it survive a reload and a
        // share rather than being a fact about this session (ADR 0001).
        const written = await admin.api.get(`/api/containers/${here}/content`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        const source = ((await written.json()) as { text: string }).text;
        expect(source).toMatch(/!embed\[[0-9a-f-]+\]\{mode=embed,width=\d+\}/);

        // The same file, embedded on a page it does not live on: a card, with the caption that says
        // what it is and where it is. Nothing about the *file* changed; only where it is being drawn.
        const pictureId = /!embed\[([0-9a-f-]+)\]/.exec(source)![1];
        await writeMarkdown(admin, elsewhere, `A file from elsewhere:\n\n!embed[${pictureId}]{mode=embed}\n`);
        await admin.api.dispose();

        await page.goto(`/c/${elsewhere}`);
        const quoted = page.locator(".cm-note-embed-block > .cm-note-embed").locator("visible=true").first();
        await expect(quoted).toHaveAttribute("data-note-embed-chrome", "card", { timeout: 30_000 });
        await expect(quoted.locator(".note-embedded-head")).toHaveCount(1);
    });
});
