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
 *
 * The lightbox test is here rather than with the files because the thing it protects is a property of
 * the *page*: closing a picture must leave the reader where they were reading.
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

/**
 * Drops a PNG on the text, as dragging one in from a file manager does.
 *
 * The same synthetic route as {@link pasteAPicture} and for the same reason — Playwright can drive a
 * drag between two elements it can see, and the thing being dragged here is a file on the desktop.
 * `dragover` first, because the editor only takes a drop it offered to take.
 */
async function dropAPicture(content: Locator, filename: string, events = ["dragover", "drop"]): Promise<void> {
    await content.evaluate(
        (element, { data, filename: name, events: names }) => {
            const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
            const transfer = new DataTransfer();
            transfer.items.add(new File([bytes], name, { type: "image/png" }));
            const box = element.getBoundingClientRect();
            const where = {
                bubbles: true,
                cancelable: true,
                dataTransfer: transfer,
                clientX: Math.round(box.left + box.width / 2),
                clientY: Math.round(box.bottom - 4)
            };
            for (const name of names) {
                element.dispatchEvent(new DragEvent(name, where));
            }
        },
        { data: picture, filename, events }
    );
}

/** How far down the page the reader is, asked of whichever scroller is actually scrolled. */
async function scrolled(page: Page): Promise<number> {
    return page.evaluate(() => {
        let top = 0;
        const walk = (root: ParentNode): void => {
            for (const element of root.querySelectorAll("*")) {
                const html = element as HTMLElement;
                if (html.scrollHeight - html.clientHeight > 8) {
                    top = Math.max(top, html.scrollTop);
                }
                if (html.shadowRoot) {
                    walk(html.shadowRoot);
                }
            }
        };
        walk(document);
        return Math.round(top);
    });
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
        // Polled: the frame is the picture's own size, and the picture has one only once it has
        // arrived and been laid out.
        await expect.poll(async () => Math.round((await card.boundingBox())!.width), { timeout: 15_000 }).toBe(320);

        /*
         * **It rounds its own corners**, because the ring drawn around a selected embed is rounded
         * and a square-cornered photograph inside a rounded ring is the one place the two disagree.
         * There is no card left to do the rounding, so the frame does it and clips to it.
         */
        const drawn = await card.evaluate((element) => {
            const style = getComputedStyle(element);
            return {
                radius: Number.parseFloat(style.borderTopLeftRadius),
                overflow: style.overflow,
                // What the corner handle draws on the picture, which must be nothing: a blue dot in
                // the corner of a photograph reads as part of the photograph.
                corner: getComputedStyle(
                    element.closest(".cm-note-embed-block")!.querySelector(".cm-note-size-grip-corner")!,
                    "::after"
                ).content
            };
        });
        expect(drawn.radius).toBeGreaterThan(2);
        expect(drawn.overflow).toBe("hidden");
        expect(drawn.corner).toBe("none");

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

    /**
     * **A heading is a container, and the picture under it is still on the page** (ADR 0011).
     *
     * `DocumentProjection` files an embed written under a heading beneath that heading's
     * `document.section`, so a picture pasted two headings deep is two levels down in the tree while
     * being one string of text on one page. Comparing its parent with the container being drawn
     * therefore said "this lives somewhere else" and gave it the card back — reported 2026-09-21
     * about a picture in a document with sections in it, which is most documents.
     */
    /**
     * **A file dragged in from outside the product** — the other half of the same gesture.
     *
     * It did nothing at all: the editor took a container dragged from the sidebar and nothing else,
     * so a file from a file manager fell through to a page that had already decided the middle of the
     * pane was the document's. The only ways in were the clipboard and making the container in the
     * tree first. Reported 2026-09-21: *"dragging a document there should work too"*.
     */
    test("takes a picture dragged in from outside", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const id = await seedDocument(admin, `Dropped ${stamp}`, "A line to drop under.\n");
        const filename = `dropped-${stamp}.png`;

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });

        // The rule first: a drag that promises nothing is a drag nobody lets go of.
        await dropAPicture(content, filename, ["dragover"]);
        await expect(page.locator(".cm-note-block-drop-before, .cm-note-block-drop-after")).toHaveCount(1);
        await dropAPicture(content, filename);

        // Drawn as itself, exactly as a pasted one is: what it became does not depend on the door.
        const shown = page.getByTestId("file-image").first();
        await expect(shown).toBeVisible({ timeout: 30_000 });
        await expect(page.locator(".cm-note-embed-block > .cm-note-embed").first()).toHaveAttribute(
            "data-note-embed-chrome",
            "none"
        );

        // And it is a container filed on the page, which is what makes it the page's to collect.
        const children = await admin.api.get(`/api/containers/${id}/children`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        const filed = (await children.json()) as { items: { title: string; type: string }[] };
        expect(filed.items.map((item) => item.title)).toContain(filename);
        await admin.api.dispose();
    });

    test("is still a picture when it was pasted under a heading", async ({ page }) => {
        const admin = await adminApi();
        const id = await seedDocument(
            admin,
            `Sectioned ${Date.now()}`,
            "# A page\n\n## A section\n\n### A subsection\n\nText under the subsection.\n\n"
        );

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.press("Control+End");
        await pasteAPicture(content);
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });
        /*
         * One more keystroke, and it is not padding.
         *
         * The re-filing happens when the server settles the document and looks at where each embed
         * sits among the headings, and the paste's own settle can run *before* the embed reaches it —
         * so whether a picture is filed under its section a second later is a race. A further edit is
         * a further settle, and this is a test about where the picture ends up rather than about how
         * quickly it gets there.
         */
        await page.keyboard.type("and a word after it.");

        const read = async (path: string): Promise<Record<string, string>> => {
            const response = await admin.api.get(`/api/containers/${path}`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            return (await response.json()) as Record<string, string>;
        };

        /*
         * The re-filing is the server's and lands after the paste, so it is waited for rather than
         * assumed — and waited for *first*, because without it this test proves nothing: a picture
         * still filed directly under the page would pass the assertions below for the wrong reason.
         */
        const source = (await read(`${id}/content`)).text;
        const fileId = /!embed\[([0-9a-f-]+)\]/.exec(source)![1];
        await expect
            .poll(
                async () => {
                    const parentId = (await read(fileId)).parentId;
                    return parentId === id ? "the page itself" : (await read(parentId)).type;
                },
                { timeout: 30_000 }
            )
            .toBe("document.section");
        await admin.api.dispose();

        // Reloaded, because what matters is what a reader opening the page later sees rather than
        // what the tab that pasted it happened to keep.
        await page.reload();
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });
        const card = page.locator(".cm-note-embed-block > .cm-note-embed").first();
        await expect(card).toHaveAttribute("data-note-embed-chrome", "none", { timeout: 20_000 });
        await expect(card.locator(".note-embedded-head")).toHaveCount(0);
    });

    /**
     * **Taking the picture out of the page takes it out of the tree** (ADR 0201), and putting the
     * edit back puts it back.
     *
     * A picture pasted into a page is filed on that page and drawn as part of it, so a row in the
     * sidebar for one the page no longer holds is a row for something on no page at all — one per
     * paste, for ever. Reported 2026-09-21. Deleting it outright is the wrong answer, because the
     * removal is an ordinary edit and an ordinary edit is undone; the trash is the state in between,
     * and the purge is what keeps it from becoming somewhere to tidy up.
     */
    test("takes a picture out of the tree with the text, and back with an undo", async ({ page }) => {
        const admin = await adminApi();
        const id = await seedDocument(admin, `Collected ${Date.now()}`);

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.type("Here:");
        await page.keyboard.press("Enter");
        await pasteAPicture(content);
        const shown = page.getByTestId("file-image").first();
        await expect(shown).toBeVisible({ timeout: 30_000 });

        const read = async (path: string) => {
            return admin.api.get(`/api/containers/${path}`, { headers: { authorization: `Bearer ${admin.token}` } });
        };
        const source = ((await (await read(`${id}/content`)).json()) as { text: string }).text;
        const pictureId = /!embed\[([0-9a-f-]+)\]/.exec(source)![1];
        /** "live", "trashed", or gone for good. */
        const state = async (): Promise<string> => {
            const response = await read(pictureId);
            if (!response.ok()) {
                return "purged";
            }
            return ((await response.json()) as { deletedAt: string | null }).deletedAt ? "trashed" : "live";
        };
        expect(await state()).toBe("live");

        const remove = async (): Promise<void> => {
            await page.getByTestId("file-image").first().hover();
            await page.locator(".cm-note-embed-menu").first().click();
            await page.getByRole("menuitem", { name: "Remove" }).click();
        };

        await remove();
        await expect.poll(state, { timeout: 20_000 }).toBe("trashed");

        // Undone: the picture comes back keeping its id, which is what the restored embed names.
        await content.click();
        await page.keyboard.press("Control+z");
        await expect.poll(state, { timeout: 20_000 }).toBe("live");
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 20_000 });

        // Taken out again, and this time left alone: nothing in the browser is holding it any more,
        // and nothing needs to. The trash keeps it on the same clock as everything else.
        await remove();
        await expect.poll(state, { timeout: 20_000 }).toBe("trashed");
        await page.reload();
        await expect(content).toBeVisible({ timeout: 20_000 });
        expect(await state()).toBe("trashed");

        // **And it is in nobody's trash listing** (ADR 0202): nobody deleted this picture, so being
        // asked to tidy it up would be being asked about an edit that was already made.
        const listed = await admin.api.get("/api/containers/trash", {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        const trash = (await listed.json()) as { items: { container: { id: string } }[] };
        expect(trash.items.map((entry) => entry.container.id)).not.toContain(pictureId);
        await admin.api.dispose();
    });

    /**
     * The condition no client could check: **somebody else is drawing it**.
     *
     * An embed copied onto a second page makes that page a reader of this picture, and the page it
     * happens to be filed under does not get to delete what another page is showing. The graph of who
     * reads what lives on the server, which is why the decision does too (ADR 0202).
     */
    test("leaves a picture a second page is drawing", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const here = await seedDocument(admin, `Owner ${stamp}`);
        const quoting = await seedDocument(admin, `Quoting ${stamp}`);

        await signIn(page);
        await page.goto(`/c/${here}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await pasteAPicture(content);
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });

        const written = await admin.api.get(`/api/containers/${here}/content`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        const pictureId = /!embed\[([0-9a-f-]+)\]/.exec(((await written.json()) as { text: string }).text)![1];
        await writeMarkdown(admin, quoting, `Look at this:\n\n!embed[${pictureId}]{mode=embed}\n`);

        await page.getByTestId("file-image").first().hover();
        await page.locator(".cm-note-embed-menu").first().click();
        await page.getByRole("menuitem", { name: "Remove" }).click();
        await page.reload();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await page.waitForTimeout(3_000);

        const row = await admin.api.get(`/api/containers/${pictureId}`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        expect(row.ok(), "the picture the second page draws must still be there").toBeTruthy();
        expect(((await row.json()) as { deletedAt: string | null }).deletedAt).toBeNull();
        await admin.api.dispose();
    });

    /**
     * Closing the viewer must not move the page.
     *
     * Reka hands the focus back to whatever had it, and what had it is `.cm-content` — one element as
     * tall as the whole document, so focusing it scrolls it into view from its top. The reader lands
     * on the first line of a page they were halfway down, and the picture they were looking at is a
     * screen and a half below them. Reported 2026-09-21 about the backdrop, which is the only one of
     * the three ways out that showed it; the other two are here because they are harmless by accident
     * rather than by design.
     */
    test("puts the reader back where they were when the viewer closes", async ({ page }) => {
        const admin = await adminApi();
        const prose = Array.from({ length: 60 }, (_, line) => `Paragraph ${line}, long enough to scroll past.`);
        const id = await seedDocument(
            admin,
            `Deep picture ${Date.now()}`,
            `# A long page\n\n${prose.join("\n\n")}\n\n`
        );
        await admin.api.dispose();

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.press("Control+End");
        await pasteAPicture(content);

        const shown = page.getByTestId("file-image").first();
        const viewer = page.getByTestId("image-preview-image");
        await expect(shown).toBeVisible({ timeout: 30_000 });

        for (const how of ["backdrop", "escape", "button"] as const) {
            await shown.scrollIntoViewIfNeeded();
            const depth = await scrolled(page);
            expect(depth, "the picture has to be below the fold for this to mean anything").toBeGreaterThan(200);

            await shown.click();
            await expect(viewer).toBeVisible();
            if (how === "backdrop") {
                await page.mouse.click(40, 500);
            } else if (how === "escape") {
                await page.keyboard.press("Escape");
            } else {
                await page.getByTestId("image-preview-close").click();
            }
            await expect(viewer).toBeHidden();
            // Held, not merely true for an instant: the viewer fades out, and anything it was going
            // to do to the page it does on the way.
            await page.waitForTimeout(1000);
            expect(await scrolled(page), `closing with the ${how} moved the page`).toBeGreaterThan(depth - 40);
        }

        // And the focus comes back to the text, so the next keystroke is typing rather than nothing.
        // Polled, because the viewer holds its focus trap until it has finished fading out.
        await expect
            .poll(
                async () =>
                    page.evaluate(() => {
                        let element: Element | null = document.activeElement;
                        while (element?.shadowRoot?.activeElement) {
                            element = element.shadowRoot.activeElement;
                        }
                        return String(element?.className ?? "");
                    }),
                { timeout: 5_000 }
            )
            .toContain("cm-content");
    });
});
