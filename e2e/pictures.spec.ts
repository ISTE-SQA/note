import { expect, test, type Page, type Locator } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    expandRow,
    pluginOrigin,
    testsRoot,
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
     * **Taking the picture out of the page takes it out of the tree** (ADR 0011), and putting the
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
        // Watched across the whole window rather than looked at once after it: what is being checked
        // is that a message never appeared, and the restore takes a settle to land.
        const watching = (async (): Promise<number> => {
            let seen = 0;
            const until = Date.now() + 2_000;
            while (Date.now() < until) {
                seen += await page.getByTestId("embed-denied").count();
                await page.waitForTimeout(50);
            }
            return seen;
        })();
        await page.keyboard.press("Control+z");
        expect(await watching, "the picture must never be reported as unreadable on its way back").toBe(0);
        // The text first and the row second: the undo is the editor's and the restore is the server's,
        // and a failure has to be able to say which of the two did not happen.
        const text = async (): Promise<string> =>
            ((await (await read(`${id}/content`)).json()) as { text: string }).text;
        await expect
            .poll(async () => (await text()).includes(pictureId), {
                message: "the undo must put the embed back into the text",
                timeout: 20_000
            })
            .toBe(true);
        await expect
            .poll(state, { message: "the page must restore what it holds again", timeout: 20_000 })
            .toBe("live");
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 20_000 });
        // And comes back as a picture. It is the same picture on the same page, so anything else is
        // the page having forgotten what it is between the two keystrokes. Reported 2026-09-21.
        const back = page.locator(".cm-note-embed-block > .cm-note-embed").first();
        await expect(back).toHaveAttribute("data-note-embed-chrome", "none", { timeout: 20_000 });
        await expect(back.locator(".note-embedded-head")).toHaveCount(0);

        // Taken out again, and this time left alone: nothing in the browser is holding it any more,
        // and nothing needs to. The trash keeps it on the same clock as everything else.
        await remove();
        await expect.poll(state, { timeout: 20_000 }).toBe("trashed");
        await page.reload();
        await expect(content).toBeVisible({ timeout: 20_000 });
        expect(await state()).toBe("trashed");

        // **And it is in nobody's trash listing** (ADR 0011): nobody deleted this picture, so being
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
     * reads what lives on the server, which is why the decision does too (ADR 0011).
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
     * **Dragging a picture from one part of a page to another moves it. It does not upload it again.**
     *
     * The gesture a person makes with a picture is to drag the picture — there is no chrome on one to
     * take hold of (ADR 0011) — and that is a gesture the browser already knows: Chromium puts the
     * image in the drag as a **file**, with a uuid for a name. So the drop arrived at the editor
     * indistinguishable from a screenshot dropped in from the desktop and was taken as one: a second
     * file container, a second embed, the same bytes twice. Reported 2026-09-21, one picture dragged
     * between two sections leaving two pictures and three rows in the tree.
     *
     * Two rules together make it a move: a drag that **started in this window** is never an incoming
     * file, and a picture is its own grip, so the block goes where blocks go.
     */
    test("takes nothing in when a picture already on the page is dragged across it", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const id = await seedDocument(
            admin,
            `Dragged picture ${stamp}`,
            "# A page\n\n## First section\n\nUnder the first heading.\n\n## Second section\n\nUnder the second heading.\n"
        );
        const source = async (): Promise<string> => {
            const response = await admin.api.get(`/api/containers/${id}/content`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            return ((await response.json()) as { text: string }).text;
        };

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        // The end of the page, which is inside the second section.
        await content.click();
        await page.keyboard.press("Control+End");
        await pasteAPicture(content);
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });
        await expect.poll(source, { timeout: 30_000 }).toContain("!embed[");
        const embeds = (text: string): number => text.split("!embed[").length - 1;
        expect(embeds(await source())).toBe(1);

        /*
         * **The gesture, as the browser performs it.** Measured under Chromium on 2026-09-21: picking
         * up the rendered picture raises a `dragstart` whose store holds `text/uri-list`, `text/html`
         * **and one file** — so what arrives at the editor a moment later is shaped exactly like a
         * screenshot dropped in from the desktop, and was taken as one.
         *
         * Driven by hand rather than by `page.dragAndDrop`, which is not able to show this: Playwright
         * re-creates the drag store as it moves the pointer, and the file is not in the copy.
         */
        await page
            .getByTestId("file-image")
            .first()
            .evaluate((image) => {
                image.dispatchEvent(new DragEvent("dragstart", { bubbles: true, composed: true, cancelable: true }));
            });
        await dropAPicture(content, `${stamp}-ffff-4a4a-9b39-e178eb04628a.png`);

        // Nothing arrived: one picture, one embed, and the tree has the one file it always had.
        await expect(page.getByTestId("file-image")).toHaveCount(1, { timeout: 15_000 });
        await page.waitForTimeout(2_000);
        expect(embeds(await source())).toBe(1);
        await admin.api.dispose();
    });

    /**
     * **And the gesture does what it looks like: the picture moves.**
     *
     * A picture has no chrome to take hold of, so the grip in the margin is not the thing a person
     * reaches for — the picture is. It is now its own grip, which makes the drag a block move like any
     * other, and what the drop writes is one line of markdown in a different place.
     *
     * A real pointer drag rather than a synthesised one, which Chromium turns into a real drag: that
     * is the whole point. What it cannot show is the file the browser puts in the store — Playwright
     * re-creates the store as it moves — and that half is the test above.
     */
    test("moves a picture dragged across the page", async ({ page }) => {
        const admin = await adminApi();
        const id = await seedDocument(
            admin,
            `Moved picture ${Date.now()}`,
            "# A page\n\n## First section\n\nUnder the first heading.\n\n## Second section\n\nUnder the second heading.\n"
        );
        const source = async (): Promise<string> => {
            const response = await admin.api.get(`/api/containers/${id}/content`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            return ((await response.json()) as { text: string }).text;
        };

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.press("Control+End");
        await pasteAPicture(content);
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });
        // Where it was pasted: at the end, under the second heading.
        await expect
            .poll(async () => (await source()).indexOf("!embed["), { timeout: 30_000 })
            .toBeGreaterThan((await source()).indexOf("## Second section"));

        const picture = (await page.getByTestId("file-image").first().boundingBox())!;
        const text = (await content.boundingBox())!;
        await page.mouse.move(picture.x + picture.width / 2, picture.y + picture.height / 2);
        await page.mouse.down();
        // Two moves before the target: the first is what the browser needs to start a drag at all.
        await page.mouse.move(picture.x, picture.y - 60, { steps: 15 });
        await page.mouse.move(text.x + 40, text.y + 70, { steps: 15 });
        await page.mouse.up();

        // Above the first heading now, and still the same one picture.
        await expect
            .poll(async () => (await source()).indexOf("!embed["), { timeout: 30_000 })
            .toBeLessThan((await source()).indexOf("## First section"));
        expect((await source()).split("!embed[").length - 1).toBe(1);
        await expect(page.getByTestId("file-image")).toHaveCount(1);
        await admin.api.dispose();
    });

    /**
     * **A picture filed under a heading stays under it**, however often anybody's tree settles.
     *
     * Where a container sits lives in its root's tree document (ADR 0003); `parent_id` is the
     * denormalisation of it. The projection files an embedded picture under the heading it is
     * written below (ADR 0011) — and did it in SQL alone, so the document went on saying the picture
     * was a child of the page. Every settle of that document, which is every create and every move
     * anybody makes anywhere in the root, then compared the two, believed the node and moved the
     * picture back out to the top of the page; the next keystroke filed it again. The reporter saw
     * one picture in the first heading, one in the second and one at the top, for a single file.
     * Reported 2026-09-21.
     */
    test("leaves a picture filed under its heading when the tree settles", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const id = await seedDocument(
            admin,
            `Filed picture ${stamp}`,
            "# A page\n\n## First section\n\nUnder the first heading.\n"
        );
        const childrenOf = async (containerId: string): Promise<{ id: string; title: string }[]> => {
            const response = await admin.api.get(`/api/containers/${containerId}/children`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            return ((await response.json()) as { items: { id: string; title: string }[] }).items;
        };

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.press("Control+End");
        await pasteAPicture(content);
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });

        // The page holds one child, the heading, and the heading holds the picture.
        await expect
            .poll(async () => (await childrenOf(id)).map((row) => row.title), { timeout: 30_000 })
            .toEqual(["First section"]);
        const section = (await childrenOf(id))[0]!.id;
        await expect.poll(async () => (await childrenOf(section)).length, { timeout: 30_000 }).toBe(1);

        // Something else in the same root, which is what settles the tree document: a create writes
        // it, and the reconciler that follows is the step that used to undo the filing.
        await createContainer(admin, await testsRootId(admin), "directory", `Settling ${stamp}`);
        // A bounded wait rather than a poll, because what is being waited for is a thing that must
        // *not* happen: the quiet period is 400ms and the reconcile follows it.
        await page.waitForTimeout(3_000);

        expect((await childrenOf(section)).length).toBe(1);
        expect((await childrenOf(id)).map((row) => row.title)).toEqual(["First section"]);
        await admin.api.dispose();
    });

    /**
     * **A heading that loses the last thing under it stops offering to open**, without a reload.
     *
     * The sidebar draws a chevron on a row whose level it has not loaded from the row's own
     * `hasChildren`, and until this nothing could ever take one away: a pushed child sets it, the
     * store's `cache` refuses to clear it (a create answers `false` whatever is under it), and a live
     * change pushes only the container it is about — the picture, not the heading it left. So moving
     * the one picture out of a section left the section with a chevron that opened onto nothing.
     * Reported 2026-09-21.
     */
    test("takes the chevron off a heading when the picture under it moves to another", async ({ page }) => {
        const admin = await adminApi();
        const stamp = Date.now();
        const first = `Keeps ${stamp}`;
        const second = `Empties ${stamp}`;
        const title = `Chevron ${stamp}`;
        const id = await seedDocument(admin, title, `# A page\n\n## ${first}\n\nfirst.\n\n## ${second}\n\nsecond.\n`);
        const source = async (): Promise<string> => {
            const response = await admin.api.get(`/api/containers/${id}/content`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            return ((await response.json()) as { text: string }).text;
        };

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.press("Control+End");
        await pasteAPicture(content);
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });

        // The page open in the tree and its headings showing — but the headings themselves never
        // opened, which is the state every row the reader has not clicked is in.
        await expandRow(page, title);
        const heading = (name: string) => page.getByRole("treeitem", { name, exact: true }).first();
        await expect(heading(second)).toHaveAttribute("aria-expanded", "false", { timeout: 30_000 });

        // The picture's line moved under the other heading, as a drag in the text leaves it.
        const text = await source();
        const line = /!embed\[[0-9a-f-]+\]\{[^}]*\}\n?/.exec(text)![0];
        const moved = text.replace(line, "").replace(`## ${first}\n\n`, `## ${first}\n\n${line.trimEnd()}\n\n`);
        await writeMarkdown(admin, id, moved);

        await expect(heading(first)).toHaveAttribute("aria-expanded", "false", { timeout: 30_000 });
        await expect(heading(second)).not.toHaveAttribute("aria-expanded", /.*/, { timeout: 30_000 });
        await admin.api.dispose();
    });

    /**
     * **A heading opened on its own is still the page**, as far as a picture written under it goes.
     *
     * A section is a container (ADR 0011) and can be opened from the tree, and what it draws is a
     * range of the document's text. The picture in it is filed on the **document** — the page it is
     * part of — and it grew a card the moment the section was opened, while having none in the page
     * itself. Reported 2026-09-21.
     *
     * Two things were wrong and both are here. A section's view is a **core** view: mounted as an
     * ordinary component with no shadow root and no plugin root, so nothing above the picture said
     * which container was being drawn, and the question could not even be asked. And the question
     * itself only climbed from the picture — "is this filed under the thing I am inside" — which a
     * section can never satisfy, because it is *below* the page the picture is filed on.
     *
     * The picture is written twice on purpose: the first occurrence decides where it is filed, so the
     * one in the lead keeps it on the document however often it is shown further down. That makes the
     * case deterministic instead of a race with the server's re-filing.
     */
    test("draws a picture of the page as a picture when a section of it is opened", async ({ page }) => {
        const admin = await adminApi();
        const title = `Sectioned picture ${Date.now()}`;
        const id = await seedDocument(admin, title, "# A page\n\n");

        await signIn(page);
        await page.goto(`/c/${id}`);
        const content = page.locator(".cm-content").first();
        await expect(content).toBeVisible({ timeout: 20_000 });
        await content.click();
        await page.keyboard.press("Control+End");
        await pasteAPicture(content);
        await expect(page.getByTestId("file-image").first()).toBeVisible({ timeout: 30_000 });

        const source = async (): Promise<string> => {
            const response = await admin.api.get(`/api/containers/${id}/content`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
            return ((await response.json()) as { text: string }).text;
        };
        await expect.poll(source, { timeout: 30_000 }).toContain("!embed[");
        const embed = /!embed\[[0-9a-f-]+\]\{[^}]*\}/.exec(await source())![0];
        await writeMarkdown(admin, id, `# A page\n\n${embed}\n\n## A section\n\n${embed}\n`);
        await admin.api.dispose();

        // Opened the way a person opens one: from the tree, under the document it belongs to.
        await expandRow(page, testsRoot);
        await expandRow(page, title);
        const section = page.getByRole("treeitem", { name: "A section", exact: true }).first();
        await expect(section).toBeVisible({ timeout: 30_000 });
        await section.locator("[data-slot=container-row]").first().click();

        const view = page.getByTestId("section-view").first();
        await expect(view).toBeVisible({ timeout: 30_000 });
        const drawn = view.locator("[data-note-embed-chrome]").first();
        await expect(drawn).toHaveAttribute("data-note-embed-chrome", "none", { timeout: 30_000 });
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
