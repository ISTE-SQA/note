import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminName,
    adminPassword,
    createContainer,
    expandRow,
    pluginOrigin,
    revealRow,
    testsRoot,
    testsRootId,
    waitUntilFindable,
    writeMarkdown,
    type Admin
} from "./fixtures.js";

/**
 * Milestone 3's acceptance criteria, in a real browser:
 *
 * - the line under the cursor shows raw markdown and every other line renders (§7.1, ADR 0001),
 * - two people edit one document at once and see each other's cursors,
 * - an embed survives copy-paste into a second document,
 * - and the platform can produce the document's text projection without a browser (§5).
 *
 * The document plugin is installed the same way every plugin is — by URL, through the admin API.
 */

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

/**
 * The same row, once it is one.
 *
 * The tree renders only the rows in its window, so a row below the fold is not merely invisible — it
 * is not in the document, and waiting for it waits for ever. That bites in this file rather than
 * anywhere else because `Tests` is emptied at the *start* of a run: by the time the later tests here
 * create a fixture, it is dozens of rows down. It is why the collaborative-cursor test failed at 128
 * of 139 in a full run and passed every time on its own.
 *
 * `revealRow` returns at once when the row is already there, so going through this costs nothing.
 */
async function shownRow(page: Page, title: string) {
    await revealRow(page, title);
    return row(page, title);
}

/**
 * Creates a directory inside the fixture directory, through the API.
 *
 * The embed test needs something that is *not* a document to embed, and it has to be something this
 * run made: a title borrowed from whatever happens to be in the tree is a title that is missing on a
 * fresh database.
 */
async function seedDirectory(title: string): Promise<void> {
    const admin = await adminApi();
    await createContainer(admin, await testsRootId(admin), "directory", title);
    await admin.api.dispose();
}

/** Creates a document inside the fixture directory, through that row's context menu, and opens it. */
async function createDocument(page: Page, title: string): Promise<void> {
    (await shownRow(page, testsRoot)).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Document", exact: true }).click();
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(title);
    await editor.press("Enter");
    (await shownRow(page, title)).click();
    await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
}

/**
 * Holds back every container frame this window is sent **after** its copy has gone level.
 *
 * The race this makes deterministic is a real one and it is milliseconds wide: a container and the
 * text that embeds it travel to another window by different roads — the text on the document's own
 * sync, the row on the change feed, which the gateway answers in bursts. This is that ordering, held
 * still long enough to assert on; the copy itself is untouched, so the window boots, signs in and
 * opens a document exactly as it would.
 *
 * Written as a function of one argument and installed with `addInitScript(fn, delayMs)`, because an
 * init script is **serialised**: a value closed over here does not exist in the page, and the first
 * frame it holds throws a `ReferenceError` inside a listener nobody is watching. The symptom is a
 * window that quietly stops applying container frames altogether, which looks exactly like the
 * product bug this test is about.
 */
function holdContainerFrames(delayMs: number): void {
    const Native = window.WebSocket;
    let levelled = false;

    class Held extends Native {
        private handlers = new Set<(event: MessageEvent) => void>();
        private handler: ((event: MessageEvent) => void) | null = null;

        constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            super.addEventListener("message", (event: MessageEvent) => {
                if (this.holds(event)) {
                    setTimeout(() => this.deliver(event), delayMs);
                } else {
                    this.deliver(event);
                }
            });
        }

        private holds(event: MessageEvent): boolean {
            if (typeof event.data !== "string") {
                // A document's own update: binary, on the same socket, and deliberately let past.
                return false;
            }
            let frame: { channel?: string; type?: string; complete?: boolean };
            try {
                frame = JSON.parse(event.data);
            } catch {
                return false;
            }
            if (frame.channel !== "sync" || frame.type !== "containers") {
                return false;
            }
            if (levelled) {
                return true;
            }
            levelled = frame.complete === true;
            return false;
        }

        private deliver(event: MessageEvent): void {
            this.handler?.call(this, event);
            for (const listener of this.handlers) {
                listener.call(this, event);
            }
        }

        override addEventListener(type: string, listener: never, options?: never): void {
            if (type === "message") {
                this.handlers.add(listener as unknown as (event: MessageEvent) => void);
                return;
            }
            super.addEventListener(type, listener, options);
        }

        override removeEventListener(type: string, listener: never, options?: never): void {
            if (type === "message") {
                this.handlers.delete(listener as unknown as (event: MessageEvent) => void);
                return;
            }
            super.removeEventListener(type, listener, options);
        }

        get onmessage(): ((event: MessageEvent) => void) | null {
            return this.handler;
        }

        set onmessage(listener: ((event: MessageEvent) => void) | null) {
            this.handler = listener;
        }
    }

    window.WebSocket = Held as unknown as typeof WebSocket;
}

/** Opens the fixture directory, so that a container made in another context can be clicked here. */
async function openFixtures(page: Page, expected: string): Promise<void> {
    await expandRow(page, testsRoot);
    await expect(await shownRow(page, expected)).toBeVisible();
}

/**
 * The container instance that is actually on screen.
 *
 * A pane keeps recently-shown tabs *mounted* (Milestone 5) and hides them with `visibility`, so an
 * unscoped `getByTestId` finds every document this test has opened, not the one in front of it.
 */
function shown(page: Page) {
    return page.locator("[data-testid=layout-instance][data-visible]");
}

/** `.first()` because an embedded container renders the same markers one shadow root further down. */
function content(page: Page) {
    return shown(page).locator("[data-slot=note-editor] .cm-content").first();
}

/**
 * Puts the caret in the editor by clicking its first line.
 *
 * Not the middle of `.cm-content`: once a document contains an embed, its middle is inside the
 * embedded container's shadow root, the click goes to that plugin, and the editor never takes focus —
 * so the next Ctrl-A selects the whole page instead of the document.
 */
async function focusEditor(page: Page): Promise<void> {
    await content(page).locator(".cm-line").first().click();
}

async function type(page: Page, text: string): Promise<void> {
    await focusEditor(page);
    await page.keyboard.type(text);
}

/**
 * Drags the grip of the block whose first line contains `text`, to a point.
 *
 * The grip only appears on hover, so the pointer visits the line before it aims at the margin beside
 * it — which is also how a person finds it.
 */
async function dragBlockTo(page: Page, text: string, to: { x: number; y: number }): Promise<void> {
    const line = shown(page).locator(".cm-line").filter({ hasText: text }).first();
    await line.hover();
    const grip = line.locator(".cm-note-block-handle").first();
    const box = (await grip.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.move(to.x, to.y, { steps: 2 });
    await page.mouse.up();
}

/** The id of the table embedded in the open document, read off the card the editor drew for it. */
async function tableOf(page: Page): Promise<string> {
    const host = shown(page).locator("[data-note-embed]").first();
    await expect(host).toBeVisible({ timeout: 20_000 });
    return (await host.getAttribute("data-note-embed")) ?? "";
}

/**
 * The id of the child of `parentId` with this title, or undefined while there is not one.
 *
 * For waiting on a **container the projection makes** rather than on the row that draws it: a
 * section exists when the server says it does, and the sidebar is one of several things that finds
 * out afterwards.
 */
async function childTitled({ api, token }: Admin, parentId: string, title: string): Promise<string | undefined> {
    const listed = await api.get(`/api/containers/${parentId}/children`, {
        headers: { authorization: `Bearer ${token}` }
    });
    if (!listed.ok()) {
        return undefined;
    }
    const { items } = (await listed.json()) as { items: { id: string; title: string }[] };
    return items.find((item) => item.title === title)?.id;
}

/** The middle of a locator, for aiming a drop. */
async function centreOf(target: ReturnType<Page["locator"]>): Promise<{ x: number; y: number }> {
    const box = (await target.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Drags a sidebar row into the open document, as an embed unless a reference is asked for.
 *
 * A plain drop into a page leaves a **reference**, and shift embeds (`dropModeOf`); this says which
 * one the test wants rather than which key it presses, so the assertions read as what they check.
 *
 * The **middle** of the view, deliberately: a container dropped near a pane's edge splits the layout
 * and opens it there instead (§6.3), so an aim that drifts to the border tests the shell rather than
 * the editor. Playwright's `dragTo` is not usable here — the modifier has to be down *during* the
 * drag, and it presses and releases in one call.
 */
async function dragRowIntoDocument(page: Page, title: string, mode: DropMode = "embed"): Promise<void> {
    const source = (await (await shownRow(page, title)).boundingBox())!;
    const view = (await shown(page).getByTestId("document-view").first().boundingBox())!;
    const x = view.x + view.width / 2;
    const y = view.y + view.height / 2;
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    if (mode === "embed") {
        await page.keyboard.down("Shift");
    }
    // Two moves: the first starts the drag, the second is the one the editor sees as `dragover`.
    await page.mouse.move(x, y, { steps: 8 });
    await page.mouse.move(x, y, { steps: 2 });
    await page.mouse.up();
    if (mode === "embed") {
        await page.keyboard.up("Shift");
    }
}

/** What a drop of a sidebar row is meant to leave in a page. */
type DropMode = "embed" | "reference";

/**
 * The same drag, aimed at an exact point rather than at the middle of the view.
 *
 * For the table below, where *which part of a cell* is the whole question. An embed, which in a page
 * is the shift-held drop.
 */
async function dragRowToPoint(page: Page, title: string, x: number, y: number): Promise<void> {
    const source = (await (await shownRow(page, title)).boundingBox())!;
    const from = { x: source.x + source.width / 2, y: source.y + source.height / 2 };
    await dragPointToPoint(page, from, { x, y }, { shift: true });
}

/**
 * A drag between two points. Two moves: the first starts it, the second is the `dragover` the target sees.
 *
 * No shift unless asked: a **block** picked up by its grip is moved as what it is, and shift would
 * turn it into a reference.
 */
async function dragPointToPoint(
    page: Page,
    from: { x: number; y: number },
    to: { x: number; y: number },
    options?: { shift?: boolean }
): Promise<void> {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    if (options?.shift) {
        await page.keyboard.down("Shift");
    }
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.move(to.x, to.y, { steps: 3 });
    await page.mouse.up();
    if (options?.shift) {
        await page.keyboard.up("Shift");
    }
}

test.describe("the document editor", () => {
    test.beforeAll(async () => {
        const { api, token } = await adminApi();
        // The directory plugin too: one of these tests embeds a directory in a document, which is the
        // case that proves an embed crosses plugins rather than being a document-in-a-document trick.
        // The table plugin because `/table` is a document command that creates a container of *its*
        // type, so the two only work together.
        for (const name of ["document", "directory", "table"]) {
            const response = await api.post("/api/plugins", {
                headers: { authorization: `Bearer ${token}` },
                data: { url: `${pluginOrigin}/${name}` }
            });
            expect(response.ok(), `installing the ${name} plugin returned ${response.status()}`).toBeTruthy();
        }
        // The fixture directory has to exist before a test can right-click it.
        await testsRootId({ api, token });
        await api.dispose();
    });

    test("shows raw markdown on the cursor's line and renders the others", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Doc ${Date.now()}`);

        await type(page, "# Heading\nSome **bold** text\n");

        // The cursor is now on the third, empty line. The two lines above it are rendered: the `#`
        // and the `**` are replaced, not deleted — the source still has them, which is the whole of
        // ADR 0001.
        const heading = content(page).locator(".cm-note-h1");
        await expect(heading).toBeVisible();
        await expect(heading).not.toContainText("#");
        await expect(content(page).locator(".cm-note-strong")).toHaveText("bold");
        await expect(content(page)).not.toContainText("**bold**");

        // Move the cursor onto the heading and its markup comes back. Two ArrowUps rather than a
        // click: a click lands wherever the rendered line happens to be, and the rendered heading is
        // a different height from the source one it is about to become.
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("ArrowUp");
        await expect(content(page)).toContainText("# Heading");
        // ...and the line the cursor left goes back to being rendered.
        await expect(content(page)).not.toContainText("**bold**");
    });

    /**
     * The three surfaces a selection or a right-click brings up (§7.1). One test rather than three:
     * they share a document, and what each of them costs is the setup, not the assertion.
     */
    test("formats a selection from the bar, and offers a menu on right-click", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Format ${Date.now()}`);

        await type(page, "The quick brown fox\n");
        await page.keyboard.press("Control+Home");
        for (let step = 0; step < 4; step += 1) {
            await page.keyboard.press("ArrowRight");
        }
        for (let step = 0; step < 5; step += 1) {
            await page.keyboard.press("Shift+ArrowRight");
        }

        // By its name: the link bar wears the same class for its look, hidden until a link is under the
        // caret, so the class alone is two toolbars.
        const bar = shown(page).getByRole("toolbar", { name: "Formatting" });
        await expect(bar).toBeVisible();
        await bar.getByLabel("Bold").click();
        // The markers are in the source, and the source is what the line shows while the caret is on
        // it — which it is, because the selection the bar acted on is still there.
        await expect(content(page).locator(".cm-note-strong")).toHaveText("**quick**");
        await expect(bar.getByLabel("Bold")).toHaveAttribute("aria-pressed", "true");

        // And off again, from the same selection: `toggleFormat` unwraps rather than nesting, so the
        // second press leaves the word bare instead of `****quick****`.
        await bar.getByLabel("Bold").click();
        await expect(content(page).locator(".cm-note-strong")).toHaveCount(0);
        await expect(content(page)).not.toContainText("**");

        await content(page).locator(".cm-line").first().click({ button: "right" });
        const menu = shown(page).locator(".cm-note-menu");
        await expect(menu).toBeVisible();
        await expect(menu.locator(".cm-note-menu-item")).toHaveText(["Cut", "Copy", "Paste"]);
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
    });

    /**
     * The same drag, twice, with one key between them (§7.1).
     *
     * Dropping a container into a document leaves a reference: a badge in the sentence it was dropped
     * into. Held with shift it embeds — the whole thing, rendered where it lands (the default until
     * 2026-11-24, when the two swapped). They are
     * the same gesture aimed at the same place and differ only in how much comes with it, so making
     * the second one a separate errand — drop, undo, open the slash menu, find the container again —
     * would be asking for the same drag twice.
     *
     * Gone for a day with ADR 0159 and back with ADR 0176, which is why this test is worth having:
     * the modifier is the whole of the feature, and nothing else on screen says whether it is read.
     */
    test("references a container dropped into the text, and embeds one dropped with shift", async ({ page }) => {
        const stamp = Date.now();
        const target = `Drop target ${stamp}`;
        await seedDirectory(target);
        await signIn(page);
        // Creating the document in `Tests` already opened that level, so the seeded row is on screen.
        await createDocument(page, `Drops ${stamp}`);
        await expect(await shownRow(page, target)).toBeVisible();

        await dragRowIntoDocument(page, target);
        const embed = shown(page).locator(".cm-note-embed-block");
        await expect(embed).toHaveCount(1, { timeout: 15_000 });
        await expect(shown(page).getByTestId("note-reference")).toHaveCount(0);

        // A plain drop: a badge, and *not* a second embedded copy of the directory.
        await dragRowIntoDocument(page, target, "reference");
        const badge = shown(page).getByTestId("note-reference").first();
        await expect(badge).toBeVisible({ timeout: 15_000 });
        await expect(badge).toContainText(target);
        await expect(embed).toHaveCount(1);
    });

    /**
     * A document dropped into itself becomes a **reference**, and the drop still does something.
     *
     * The failure this guards against is not a wrong badge, it is a dead tab: an embed mounts what it
     * points at, so a document containing itself mounts itself, forever. The platform answers
     * `can-embed` from the embed graph before the text is written and the drop degrades to a link,
     * which renders as a badge and mounts nothing.
     *
     * Degrading rather than refusing, restored with ADR 0176: the gesture was "put this container
     * here", and a badge that opens it is a smaller version of that. A refusal is nothing, plus a
     * toast explaining that nothing happened.
     */
    test("turns an embed that would contain its own page into a reference", async ({ page }) => {
        const title = `Loop ${Date.now()}`;
        await signIn(page);
        await createDocument(page, title);

        // The document's own row, dragged into the document it names.
        await dragRowIntoDocument(page, title);

        const badge = shown(page).getByTestId("note-reference").first();
        await expect(badge).toBeVisible({ timeout: 15_000 });
        await expect(badge).toContainText(title);
        // Nothing mounted: no embed card, and the page is still alive to be asked.
        await expect(shown(page).locator(".cm-note-embed-block")).toHaveCount(0);
        await expect(shown(page).getByTestId("document-view").first()).toBeVisible();
    });

    /**
     * A document's headings become containers (ADR 0011), nested by level, reachable from the tree.
     *
     * The two things worth pinning are the ones that were wrong first: the outline is nested by
     * **heading level** rather than by document order, and a document that had no children before
     * has to start drawing a chevron when the projection gives it one — the sidebar learns that from
     * a `containerChanged` frame for a level it has never listed.
     */
    test("turns a document's headings into containers in the tree", async ({ page }) => {
        const title = `Sections ${Date.now()}`;
        await signIn(page);
        await createDocument(page, title);

        await type(
            page,
            "# Overview\nintro\n## Background\nwhy\n## Method\nhow\n### Details\nfine print\n# Results\nwhat\n"
        );

        // The projection settles a beat after the typing stops, and the document then has children.
        const chevron = row(page, title).getByRole("button").first();
        await expect(chevron).toBeVisible({ timeout: 20_000 });
        await chevron.click();

        // Two `#` headings, so neither is the document's title: both are top-level sections.
        await expect(row(page, "Overview")).toBeVisible({ timeout: 20_000 });
        await expect(row(page, "Results")).toBeVisible();

        await row(page, "Overview").getByRole("button").first().click();
        await expect(row(page, "Background")).toBeVisible();
        await row(page, "Method").getByRole("button").first().click();
        // `### Details` sits under `## Method`, which is where its level puts it and not where the
        // order would.
        await expect(row(page, "Details")).toBeVisible();

        // Opening one shows the slice of the document under that heading, and nothing above it.
        await row(page, "Method").click();
        const section = shown(page).getByTestId("section-view").first();
        await expect(section).toBeVisible({ timeout: 15_000 });
        await expect(section).toContainText("how");
        await expect(section).toContainText("fine print");
        await expect(section).not.toContainText("intro");
        await expect(section).not.toContainText("what");
    });

    /**
     * **The sidebar offers nothing over a row it does not own** (D3).
     *
     * A section exists because a heading was typed and is renamed by `DocumentProjection` whenever
     * that heading changes, so a rename typed into the tree survived until the next time anybody
     * touched the document. It was offered anyway, along with the appearance dialog, Cut and Delete,
     * on this row and on every mirrored one — a received mail, a wiki page, a chat message. A section
     * is the one derived type an end-to-end test can make for itself, and the shell reads the same
     * `derived` flag for all of them.
     */
    test("offers no rename, appearance, cut or delete over a section it did not name", async ({ page }) => {
        const title = `Owned ${Date.now()}`;
        await signIn(page);
        await createDocument(page, title);

        // Two top-level headings, so that neither is adopted as the document's own title and both
        // become sections — the same shape the test above relies on.
        await type(page, "# Overview\nintro\n# Results\nwhat\n");

        const chevron = row(page, title).getByRole("button").first();
        await expect(chevron).toBeVisible({ timeout: 20_000 });
        await chevron.click();
        await expect(row(page, "Overview")).toBeVisible({ timeout: 20_000 });

        await row(page, "Overview").click({ button: "right" });
        const menu = page.getByRole("menu").first();
        await expect(menu).toBeVisible();

        for (const gone of ["Rename", "Appearance…", "Cut", "Copy", "Delete"]) {
            await expect(menu.getByRole("menuitem", { name: gone, exact: true })).toHaveCount(0);
        }

        // And what is left is what a row still legitimately offers: a favourite is this person's own
        // shortcut, and needs no permission over the thing it points at.
        await expect(menu.getByRole("menuitem", { name: "Add to favourites", exact: true })).toBeVisible();

        // The document above it is the person's, and keeps everything.
        await page.keyboard.press("Escape");
        await row(page, title).click({ button: "right" });
        await expect(
            page.getByRole("menu").first().getByRole("menuitem", { name: "Rename", exact: true })
        ).toBeVisible();
    });

    /**
     * **A section opens in the page it is part of** (ADR 0028).
     *
     * A section, a code fence and a table are containers with ids and backlinks, and every one of them
     * is a *range of a document's markdown*. Following a reference to one used to give a read-only
     * slice with "Open the whole document" underneath it — a paragraph with no page around it, which
     * is the same failure a mirrored chat message with no room around it was. The document captures
     * its subtree now, so the page opens and scrolls to the block.
     *
     * The badge is the gesture that matters: it is programmatic navigation, which is exactly the class
     * capture was widened to cover. The **sidebar** is not, and the test above still opens a section
     * on its own by clicking its row — that is the escape hatch, and both have to be true at once.
     */
    test("opens the page when a reference to one of its sections is followed", async ({ page }) => {
        const stamp = Date.now();
        const paper = `Paper ${stamp}`;
        const notes = `Notes ${stamp}`;
        const heading = `Zibblesection${stamp}`;

        await signIn(page);
        await createDocument(page, paper);
        await type(page, `# Overview\nintro\n## ${heading}\nthe part worth pointing at\n# Results\nwhat\n`);

        // The projection settles a beat after the typing stops; the section is a row when it has.
        const chevron = row(page, paper).getByRole("button").first();
        await expect(chevron).toBeVisible({ timeout: 20_000 });
        await chevron.click();
        await row(page, "Overview").getByRole("button").first().click();
        await expect(row(page, heading)).toBeVisible({ timeout: 20_000 });

        // A second page, and a reference in it to that section — a plain drop is a badge, and shift
        // would embed it.
        await createDocument(page, notes);
        await dragRowIntoDocument(page, heading, "reference");
        const badge = shown(page).getByTestId("note-reference").first();
        await expect(badge).toBeVisible({ timeout: 15_000 });
        await expect(badge).toContainText(heading);

        /**
         * And following it lands on the **paper**, not on a slice of it. `section-view` is the whole
         * assertion: it is what a section renders as when it is opened as itself, and before capture
         * reached this door it is what this click produced.
         */
        await badge.click();
        await expect(page.getByTestId("layout-tab").filter({ hasText: paper })).toHaveAttribute("data-active", "true", {
            timeout: 15_000
        });
        await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
        await expect(shown(page).getByTestId("section-view")).toHaveCount(0);
        await expect(content(page)).toContainText("the part worth pointing at");
    });

    /**
     * A heading has a grip, and dragging it inside its own page reorders the whole section — heading,
     * body and everything nested under it — rather than the one line the grip sits on.
     */
    test("moves a whole section when its heading is dragged within the page", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Reorder ${Date.now()}`);
        await type(page, "# Alpha\nfirst body\n# Beta\nsecond body\n");

        const before = await content(page).innerText();
        expect(before.indexOf("Alpha")).toBeLessThan(before.indexOf("Beta"));

        // Onto the top of the first line, which is where "above Alpha" is.
        const first = shown(page).locator(".cm-line").first();
        const box = (await first.boundingBox())!;
        await dragBlockTo(page, "Beta", { x: box.x + box.width / 2, y: box.y + 2 });

        await expect
            .poll(async () => {
                const text = await content(page).innerText();
                return text.indexOf("Beta") < text.indexOf("Alpha");
            })
            .toBe(true);
        // The body came with the heading, rather than the heading arriving on its own.
        const after = await content(page).innerText();
        expect(after.indexOf("second body")).toBeLessThan(after.indexOf("Alpha"));
    });

    /**
     * A block dropped on the file tree leaves a **link** (ADR 0012). The hierarchy is where things
     * are filed; a section moved out of the document that gives it its text would be a much larger
     * thing than the gesture said.
     */
    test("files a link when a heading is dragged onto the tree", async ({ page }) => {
        const title = `Filed ${Date.now()}`;
        await signIn(page);
        await createDocument(page, title);
        await type(page, "# Alpha\nfirst body\n# Beta\nsecond body\n");

        // A heading is only a container once the projection has made it, and a drop can only file a
        // link to a container that exists. The document growing a chevron says *a* section landed;
        // what this drag needs is that **Beta** did, which is a different moment and was being waited
        // for with a fixed 700 ms. At four workers that was short often enough to fail every parallel
        // run of 2026-09-16 and pass every time the file was run alone.
        await expect(row(page, title).getByRole("button").first()).toBeVisible({ timeout: 20_000 });
        const admin = await adminApi();
        const testsId = await testsRootId(admin);
        await expect
            .poll(
                async () => {
                    const documentId = await childTitled(admin, testsId, title);
                    return documentId ? Boolean(await childTitled(admin, documentId, "Beta")) : false;
                },
                { timeout: 20_000, message: "the section the drag carries has to exist before it is dragged" }
            )
            .toBe(true);
        await admin.api.dispose();

        // The row has to be in the DOM to have a centre: the tree is a virtual list and the waits
        // above scrolled it to this document. See `shell.spec.ts`.
        await revealRow(page, testsRoot);
        await dragBlockTo(page, "Beta", await centreOf(row(page, testsRoot)));

        // A second row named after the section, inside the fixture directory, carrying a link mark.
        // Revealed, because the drop's own `revealRow` put the tree back at the top.
        await revealRow(page, "Beta");
        const filed = page.getByRole("treeitem", { name: "Beta", exact: true });
        await expect(filed.first()).toBeVisible({ timeout: 20_000 });
        // The document still has its section: filing a link took nothing away.
        const text = await content(page).innerText();
        expect(text).toContain("Beta");
        expect(text).toContain("second body");
    });

    /**
     * The exception at the top (ADR 0011): a leading heading that is the only one of its level is the
     * document's *name*, not a section of it, so it makes no row.
     */
    test("makes no section for a heading that is the document's own title", async ({ page }) => {
        const title = `Titled ${Date.now()}`;
        await signIn(page);
        await createDocument(page, title);

        await type(page, "# The only heading\n\nsome prose\n\n## Inner\n\nmore\n");

        const chevron = row(page, title).getByRole("button").first();
        await expect(chevron).toBeVisible({ timeout: 20_000 });
        await chevron.click();

        // `Inner` is promoted to the top level; there is no row repeating the document's own name.
        await expect(row(page, "Inner")).toBeVisible({ timeout: 20_000 });
        await expect(row(page, "The only heading")).toHaveCount(0);
    });

    /**
     * The cell the caret is in is *filled*, not outlined.
     *
     * Asserted on the computed style rather than by eye because the failure this guards against is
     * silent: the fill is a token declared in the shell's stylesheet and read from inside the table
     * plugin's shadow root, and a version of this written with `light-dark()` compiled — through
     * Lightning CSS — to a declaration that resolved to nothing at all. The cell simply stopped
     * highlighting, in both themes, with no error anywhere. A rule that renders no colour is exactly
     * what "background is not transparent" catches.
     */
    test("fills the table cell the caret is in, and outlines nothing", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Cells ${Date.now()}`);

        await type(page, "/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();

        const cells = shown(page).locator("td[data-cell]");
        await expect(cells.first()).toBeVisible({ timeout: 20_000 });

        const cell = cells.nth(3);
        // A cell is the document editor since ADR 0072, so the thing that takes focus is its
        // `.cm-content` and the thing that wears `.cm-focused` is the editor around it.
        const field = cell.locator(".cm-content");
        // Before the caret is in it, the cell carries no fill of its own.
        const idle = await cell.evaluate((element) => getComputedStyle(element).backgroundColor);
        await field.click();
        await expect(cell.locator(".cm-editor.cm-focused")).toHaveCount(1);

        const active = await cell.evaluate((element) => getComputedStyle(element).backgroundColor);
        expect(active, "the focused cell is filled").not.toEqual(idle);
        expect(active, "and the fill actually resolves to a colour").not.toMatch(/^rgba\(0, 0, 0, 0\)$/);

        // And the editor itself draws no ring: the fill replaced it, rather than joining it.
        const outline = await cell.locator(".cm-editor").evaluate((element) => getComputedStyle(element).outlineStyle);
        expect(outline).toBe("none");
    });

    /**
     * The ring around a **selected** table is drawn at the cells' edge — not at the frame's, and not
     * at the table's either.
     *
     * The frame an embed is given is the width of the page and has to stay that way (`contain:
     * inline-size`), so the ring on the card was a page-wide rectangle around a table half that wide.
     * What replaced it is measured (`widgets.ts`, `EMBED_EXTENT_ATTRIBUTE`), and a measurement is
     * exactly the kind of thing that goes quietly wrong: a marker that stops being rendered, or a rect
     * taken before the grid is laid out, both leave the inset at zero, which is the old page-wide ring
     * back again with nothing to show for it.
     *
     * Three positions, then, all read off the same drawn frame: the empty part of it to the right of
     * the table, the column of row grips between the table's edge and its cells' — chrome that is
     * invisible until it is pointed at, so the ring belongs inside it — and where the ring actually
     * landed.
     */
    test("rings a selected table at the cells' edge, not the page's", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Ring ${Date.now()}`);

        await type(page, "/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();

        const wrapper = shown(page).locator(".cm-note-embed-block").first();
        await expect(shown(page).locator("td[data-cell]").first()).toBeVisible({ timeout: 20_000 });

        // The command leaves the caret on the line *under* the card it just made, in a focused
        // editor, and an arrow key that reaches a block embed selects it (§7.1).
        await page.keyboard.press("ArrowUp");
        await expect(wrapper).toHaveClass(/cm-note-embed-selected/, { timeout: 10_000 });

        const edges = await wrapper.evaluate((element) => {
            const style = getComputedStyle(element);
            const inset = (name: string): number => {
                const value = parseFloat(style.getPropertyValue(name));
                return Number.isFinite(value) ? value : 0;
            };
            // Everything the table drew is two shadow roots down: one the shell opened, one the
            // plugin did, and `querySelector` sees through neither.
            const deep = (root: ParentNode, selector: string): Element[] => {
                const found = [...root.querySelectorAll(selector)];
                for (const child of root.querySelectorAll("*")) {
                    if (child.shadowRoot) {
                        found.push(...deep(child.shadowRoot, selector));
                    }
                }
                return found;
            };
            const frame = element.getBoundingClientRect();
            const table = deep(element, "[data-note-embed-extent]:not([data-note-embed-extent=content])")[0];
            const cells = deep(element, "td[data-cell]").map((cell) => cell.getBoundingClientRect());
            return {
                frame: frame.right,
                ring: {
                    top: frame.top + inset("--cm-note-embed-drawn-top"),
                    right: frame.right - inset("--cm-note-embed-drawn-right")
                },
                table: table?.getBoundingClientRect().right ?? null,
                cells: cells.length
                    ? { top: Math.min(...cells.map((c) => c.top)), right: Math.max(...cells.map((c) => c.right)) }
                    : null
            };
        });

        expect(edges.table, "the table marks how far it reaches").not.toBeNull();
        expect(edges.cells, "and its cells are on screen to be measured").not.toBeNull();
        const table = edges.table ?? 0;
        const cells = edges.cells ?? { top: 0, right: 0 };

        expect(edges.frame - table, "the frame is much wider than the table in it").toBeGreaterThan(40);
        expect(table - cells.right, "the grips stand outside the cells").toBeGreaterThan(4);
        expect(Math.abs(edges.ring.right - cells.right), "and the ring is drawn at the cells").toBeLessThan(4);
        expect(Math.abs(edges.ring.top - cells.top), "on the top edge as well as the right").toBeLessThan(4);
    });

    /**
     * **A word found in a cell is a hit on the page, and it takes you to the cell** (ADR 0028).
     *
     * Two halves of one gesture, and both of them were wrong. A table made on a page is a container
     * so that two people can edit one grid — not because anybody files it beside the page — and the
     * index knows it as a container like any other, so searching for a word inside one produced a
     * result called "Table" under a document that was not itself in the list. Clicking it opened the
     * page (the document captures its blocks) and stopped at the card, with the word still to find by
     * eye: the row named the wrong thing, and the click stopped one step short.
     *
     * Now the row is the page and the reveal is handed on to the table, which is the only thing that
     * can say which cell. The selection *inside the cell* is the assertion that matters — a focused
     * cell alone would pass with the caret in the first one — and so is the absence of the ring: a
     * card that is still selected means the page answered and nothing went further in.
     */
    test("finds a word in a cell, as the page, and lands in the cell", async ({ page }) => {
        const stamp = Date.now();
        const word = `gribbleflux${stamp}`;
        const title = `Cells ${stamp}`;
        await signIn(page);
        await createDocument(page, title);

        await type(page, "Alpha paragraph");
        await page.keyboard.press("Enter");
        await page.keyboard.type("/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();

        const cell = shown(page).locator("td[data-cell]").nth(4);
        await expect(cell).toBeVisible({ timeout: 20_000 });
        await cell.locator(".cm-content").first().click();
        await page.keyboard.type(word);
        await expect(cell).toContainText(word);

        // The table's own text projection has to reach the index before the palette can find it, and
        // the id it is indexed under is the table's — which the test never learns, so the wait is on
        // the query rather than on a container.
        const admin = await adminApi();
        await waitUntilFindable(admin, word, await tableOf(page));
        await admin.api.dispose();

        await page.keyboard.press("Control+k");
        await page.getByTestId("search-palette-input").fill(word);
        const hit = page.getByTestId("search-hit").filter({ hasText: word }).first();
        await expect(hit).toBeVisible({ timeout: 15_000 });
        // The page's name, not the block's: one row for one place.
        await expect(hit).toContainText(title);
        await hit.click();

        // In the cell, with the word selected — not on the card, and not in the first cell.
        const landed = shown(page).locator("td[data-cell]").nth(4);
        await expect(landed.locator(".cm-editor.cm-focused")).toHaveCount(1, { timeout: 20_000 });
        await expect(landed.locator(".cm-selectionBackground").first()).toBeVisible();
        await expect(shown(page).locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(0);
    });

    /**
     * **The strip either side of the text is the page**, and pressing there lands on the line beside
     * it — a caret for a paragraph, the ring for a card (`margin-click.ts`).
     *
     * The content has a measure so prose stays readable, and CodeMirror hears about nothing outside
     * it. What that cost was reported on 2026-08-28: to the left of a line nothing happened at all,
     * and to the right of a *card* the caret landed on the line underneath it, because the browser's
     * own answer for a point past an atomic widget is the nearest position it can hold. A table is
     * the worst of it — it is as wide as its columns, so the space beside one is the margin and
     * never the measure, and selecting the whole grid with the pointer was impossible.
     *
     * Both margins, because they failed differently and could be fixed one at a time by accident.
     */
    test("takes a press in the margin as the line beside it", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Margins ${Date.now()}`);

        await type(page, "Alpha paragraph");
        await page.keyboard.press("Enter");
        await page.keyboard.type("/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        await expect(shown(page).locator("td[data-cell]").first()).toBeVisible({ timeout: 20_000 });

        const editor = content(page);
        const box = (await editor.boundingBox())!;
        // Well outside the text and well inside the pane: the strip is 1.5rem at its narrowest and
        // half the difference between the measure and the pane at its widest.
        const left = box.x - 20;
        const right = box.x + box.width + 20;

        const paragraph = (await shown(page).locator(".cm-line").filter({ hasText: "Alpha" }).first().boundingBox())!;
        await page.mouse.click(left, paragraph.y + paragraph.height / 2);
        await page.keyboard.type("X");
        await expect(editor).toContainText("XAlpha paragraph");

        // The card, from either side. `land` selects it rather than putting a caret on a line that
        // has no positions to put one on.
        const wrapper = shown(page).locator(".cm-note-embed-block").first();
        const card = (await wrapper.boundingBox())!;
        await page.mouse.click(left, card.y + card.height / 2);
        await expect(wrapper).toHaveClass(/cm-note-embed-selected/);

        await page.mouse.click(left, paragraph.y + paragraph.height / 2);
        await expect(wrapper).not.toHaveClass(/cm-note-embed-selected/);

        await page.mouse.click(right, card.y + card.height / 2);
        await expect(wrapper).toHaveClass(/cm-note-embed-selected/);
    });

    /**
     * Each grip is centred on the row or the column it opens the menu for.
     *
     * Worth a test rather than an eye because both ways of getting it wrong are silent and neither
     * changes the layout: the row gutter's `vertical-align: middle` was a single class against
     * `.note-table td`'s class-and-element and simply lost, and once it won, the strut under the
     * button's baseline still held the ⋮ a constant few pixels low. Nothing moves, nothing errors, and
     * a control that is four pixels off the row it belongs to is exactly the kind of thing that is
     * noticed and never reported.
     */
    test("centres a grip on the row or column it belongs to", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Grips ${Date.now()}`);

        await type(page, "/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        await expect(shown(page).locator("td[data-cell]").first()).toBeVisible({ timeout: 20_000 });

        // Boxes, not visibility: a grip is transparent until the pointer is on the table, and it has
        // occupied its square the whole time — that is what stops the grid moving when it fades in.
        const centre = async (locator: ReturnType<typeof shown>) => {
            const box = await locator.boundingBox();
            expect(box, "the control is laid out").not.toBeNull();
            return { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
        };

        const row = shown(page).locator("tbody tr").first();
        const rowCentre = await centre(row.locator("td[data-cell]").first());
        const rowGrip = await centre(row.locator(".note-table-rowgrip .note-table-grip"));
        expect(Math.abs(rowGrip.y - rowCentre.y), "the ⋮ sits on its row's middle").toBeLessThan(1);

        const column = shown(page).locator("thead th").first();
        const columnCentre = await centre(column);
        const columnGrip = await centre(column.locator(".note-table-grip"));
        expect(Math.abs(columnGrip.x - columnCentre.x), "as the ⋯ does on its column's").toBeLessThan(1);
    });

    /**
     * A table's menu is drawn over the card below it, not under it.
     *
     * Every embed used to be `isolate` on its own, so the menu's `z-index` counted only inside its
     * own card — and the next card on the page, painting later, painted on top. A last-row menu hangs
     * past the bottom of its table, so its lower items sat under the next table's grips and cells,
     * which took the clicks. A mouse click at the item's centre rather than `locator.click()`: the
     * point is what is *on top* there, and a locator aims at the button whatever covers it.
     */
    test("opens a row menu over the table below it", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Stacked tables ${Date.now()}`);

        const insertTable = async () => {
            await page.keyboard.type("/table");
            const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
            await expect(command).toBeVisible({ timeout: 10_000 });
            await command.click();
        };
        await type(page, "Intro\n");
        await insertTable();
        await expect(shown(page).locator(".note-table")).toHaveCount(1, { timeout: 20_000 });
        // Back onto the paragraph above and a new line under it, so the second table lands directly
        // against the first — whichever of the two ends up above, they are neighbours.
        await content(page).locator("> .cm-line").first().click();
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await insertTable();
        await expect(shown(page).locator(".note-table")).toHaveCount(2, { timeout: 20_000 });

        const upper = shown(page).locator(".note-table").first();
        await upper.locator("tbody tr").last().hover();
        await upper.locator(".note-table-rowgrip .note-table-grip").last().click();

        // In the pane rather than in the table: the menu is a popover, portalled out of the grid.
        const remove = shown(page).getByRole("button", { name: "Delete row" });
        await expect(remove).toBeVisible();
        // Its own grip closes it, rather than the press dismissing it and the click opening it again.
        const grip = upper.locator(".note-table-rowgrip .note-table-grip").last();
        await grip.click();
        await expect(remove).toHaveCount(0);
        await grip.click();
        await expect(remove).toBeVisible();
        const box = (await remove.boundingBox())!;
        const below = (await shown(page).locator(".note-table").last().boundingBox())!;
        expect(box.y + box.height, "the item reaches over the next table").toBeGreaterThan(below.y);

        // The click landed on the item, not on what is under it: the row goes, and nothing asks first.
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(upper.locator("tbody tr")).toHaveCount(2);
        await expect(page.getByText("Delete row 3?")).toHaveCount(0);
    });

    test("deletes a column without asking", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Column delete ${Date.now()}`);

        await type(page, "/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const header = shown(page).locator(".note-table thead th .note-table-grip");
        await expect(header).toHaveCount(3, { timeout: 20_000 });

        await shown(page).locator("thead th").first().hover();
        await header.first().click();
        await shown(page).getByRole("button", { name: "Delete column" }).click();

        await expect(header).toHaveCount(2);
        await expect(page.getByText("Delete column 1?")).toHaveCount(0);
    });

    /**
     * A container dropped **anywhere in a cell** goes into that cell, and the column makes room for it.
     *
     * Two failures, both found by hand on 2026-08-26 and neither visible to a test of the DOM alone:
     *
     * - A row is as tall as its tallest cell, so once one cell holds a page the rest of the row is
     *   mostly empty `<td>`. Nothing was listening there, so a drop aimed at the middle of such a
     *   cell — which is where anybody aims — reached the shell's pane instead and opened the
     *   container in a tab. Hence the aim at the *bottom* of the second cell, and the tab count.
     * - A card takes its width from the page it is on, and a cell is not a page: the embed was drawn
     *   98px wide and 723px tall, one letter to a line, in a cell that had been 113 by 33. The same
     *   card one paragraph above the table fills the embed measure.
     *
     * The width is asserted as a floor rather than a number because it is one: `--note-table-embed-min`
     * is what the column is asked for, and automatic table layout gives it that or more.
     */
    test("takes a container dropped anywhere in a cell, and gives it room", async ({ page }) => {
        const stamp = Date.now();
        const first = `Cell drop A ${stamp}`;
        const second = `Cell drop B ${stamp}`;
        await seedDirectory(first);
        await seedDirectory(second);
        await signIn(page);
        await createDocument(page, `Cell drops ${stamp}`);
        await expect(row(page, second)).toBeVisible();

        await type(page, "/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const cell = (index: string) => shown(page).locator(`td[data-cell="${index}"]`).first();
        await expect(cell("1-0")).toBeVisible({ timeout: 20_000 });

        const narrow = (await cell("1-0").boundingBox())!;
        // Onto the cell's one line of text, which is the case that always worked.
        await dragRowToPoint(page, first, narrow.x + narrow.width / 2, narrow.y + 8);
        await expect(cell("1-0").locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        const card = (await cell("1-0").locator(".cm-note-embed").first().boundingBox())!;
        expect(card.width, "the column made room for the card").toBeGreaterThan(250);
        // Not a column of syllables — that failure was 98 by 723. A ratio rather than "shorter than wide",
        // because the card is as tall as what it holds: an empty directory's toolbar and empty state are
        // about 250px at this width, which is about the width itself and says nothing either way.
        expect(card.height, "so it is not a column of syllables").toBeLessThan(card.width * 2);

        // And onto the dead space of the neighbour the tall row has just created.
        const tall = (await cell("1-1").boundingBox())!;
        expect(tall.height, "the row is now much taller than its text").toBeGreaterThan(100);
        await dragRowToPoint(page, second, tall.x + tall.width / 2, tall.y + tall.height - 20);
        await expect(cell("1-1").locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        // One drop, one outcome: the pane did not also open what was dropped.
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        await expect(cell("1-0").locator(".cm-note-embed-block")).toHaveCount(1);
    });

    /**
     * **One ring on the page**, whichever editor holds it.
     *
     * A document used to be one editor and the selected card was that editor's business. Since a cell
     * is an editor too (ADR 0072) a page routinely holds a dozen, each with its own idea of what is
     * selected and none of them aware of the others — so a card ringed in the page stayed ringed while
     * the caret moved into a cell, and selecting a card in that cell drew a second ring. Reported from
     * a screenshot with three highlights in it.
     *
     * Asserted as a **count over the whole page** rather than on either card, because the failure is
     * precisely that a second one exists somewhere else: an assertion scoped to one editor passes in
     * both worlds.
     */
    test("rings one card on the page, whichever editor it is in", async ({ page }) => {
        const stamp = Date.now();
        const target = `One ring ${stamp}`;
        await seedDirectory(target);
        await signIn(page);
        await createDocument(page, `Rings ${stamp}`);
        await expect(await shownRow(page, target)).toBeVisible();

        // A card in the page — the table itself — and a card in one of its cells.
        await type(page, "Before the table\n/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const cell = shown(page).locator('td[data-cell="1-1"]').first();
        await expect(cell).toBeVisible({ timeout: 20_000 });

        // A word in the cell before the card goes in. A container dropped into an **empty** editor
        // fills it and leaves no line behind (ADR 0084), which is what an empty cell asked for — so a
        // cell that is only a card has no `.cm-line` to put a caret on, and this test needs one. A
        // cell with something already written in it is the ordinary case anyway.
        await cell.locator(".cm-content").first().click();
        await page.keyboard.type("note");

        const box = (await cell.boundingBox())!;
        await dragRowToPoint(page, target, box.x + box.width / 2, box.y + 8);
        await expect(cell.locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        const rings = shown(page).locator(".cm-note-embed-block.cm-note-embed-selected");
        // The card's own line is replaced by a block widget, so the `.cm-line` left in the cell is the
        // word under it — and an arrow key from there onto a block embed selects it (§7.1).
        await cell.locator(".cm-line").last().click();
        await page.keyboard.press("ArrowUp");
        await expect(rings).toHaveCount(1, { timeout: 10_000 });
        await expect(cell.locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(1);

        // Back to the page's own text: the cell's ring goes, and no second one appears.
        await content(page).locator(".cm-line").first().click();
        await expect(rings).toHaveCount(0);

        // And the other direction — the table's own card, selected from the page, is the only one.
        await page.keyboard.press("ArrowDown");
        await expect(rings).toHaveCount(1, { timeout: 10_000 });
        await expect(cell.locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(0);
    });

    /**
     * **A page that is one card and nothing else**, where the caret has nowhere to be.
     *
     * A container dropped into an empty editor fills the line it finds and leaves no blank one behind
     * (ADR 0084), which is what an empty page is. What was left then had no line at all: `park` puts
     * the caret below the selected card, or above it when the card is last, and here there is neither.
     * So the ring went and a two-pixel text caret was drawn at the corner of the card — jumping from
     * its left edge to its right on an arrow key, which is what "the cursor behaves weirdly" was
     * (reported 2026-08-28, with a screenshot of the bar).
     *
     * A caret on a card's line is now read as that card being selected — which is also the honest
     * answer for a click beside or below a card anywhere else, since there is no text on that line to
     * put a cursor in. Enter is then the way to somewhere to type, exactly as it is for a card in the
     * middle of a page.
     */
    test("selects the card when the page holds nothing else", async ({ page }) => {
        const stamp = Date.now();
        const only = `Only a card ${stamp}`;
        await seedDirectory(only);
        await signIn(page);
        await createDocument(page, `Only a card ${stamp}`);
        await expect(row(page, only)).toBeVisible();

        /**
         * **The editor, not the view.** Every other drag in this file types into the page first, which
         * proves the editor is there; this one cannot, because an empty page is the whole point. And
         * `document-view` is not that proof: it is the outer element and is drawn at once, while
         * `NoteEditor` — which carries `containerDrop`, the extension that *takes* a drop — waits for
         * the document's handle. A drop that lands in that gap is let go of by the page and taken by
         * nobody, and the card simply never appears (one run in five, 2026-09-03).
         */
        await expect(content(page).locator("> .cm-line")).toHaveCount(1, { timeout: 15_000 });

        // Into the **empty** page, which leaves the card as the whole document.
        const view = (await shown(page).getByTestId("document-view").first().boundingBox())!;
        await dragRowToPoint(page, only, view.x + view.width / 2, view.y + view.height / 2);
        const card = content(page).locator("> .cm-note-embed-block");
        await expect(card).toHaveCount(1, { timeout: 15_000 });
        await expect(content(page).locator("> .cm-line")).toHaveCount(0);

        // A click below it — where a page normally has a line to type on — selects the card, and
        // nothing draws a caret.
        const box = (await card.boundingBox())!;
        await page.mouse.click(box.x + box.width / 2, box.y + box.height + 40);
        await expect(shown(page).locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(1);
        await expect(shown(page).locator(".cm-cursor:visible")).toHaveCount(0);

        // And the arrow keys leave it selected rather than walking the caret round its edges.
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowUp");
        await expect(shown(page).locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(1);
        await expect(shown(page).locator(".cm-cursor:visible")).toHaveCount(0);

        /**
         * **The ring belongs to the editor that has the focus** (reported 2026-09-04, of a chat
         * composer holding one quoted message: "something weird happens regarding the border").
         *
         * The state above is right and is also sticky: with nowhere to park the caret, the card stays
         * selected — and the ring used to be released only when *another editor* claimed the focus
         * (`onlySelectionOnThePage`). Clicking a tab, the sidebar or the page around the box claims
         * nothing, so a box nobody was in went on drawing a blue ring round its only card for the rest
         * of the session, which reads as a border rather than as a selection.
         */
        await page.getByTestId("layout-tab").first().click();
        await expect(shown(page).locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(0);

        // And it comes back with the focus: the card is still what Backspace and a keystroke act on.
        await page.mouse.click(box.x + box.width / 2, box.y + box.height + 40);
        await expect(shown(page).locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(1);

        // Enter is how a page like this gets somewhere to write.
        await page.keyboard.press("Enter");
        await page.keyboard.type("after the card");
        await expect(content(page).locator("> .cm-line").last()).toHaveText("after the card");
        await expect(shown(page).locator(".cm-note-embed-block.cm-note-embed-selected")).toHaveCount(0);
    });

    /**
     * A document embedded in a narrow box fills it.
     *
     * The bug this was written for: `.note-markdown` is centred with `margin-inline: auto`, and an
     * auto cross margin on a flex item turns off the stretch it would otherwise get — so the box was
     * sized to its content, and its content excluded the one thing that needed the room, because a
     * card carries `contain: inline-size` and contributes no width at all. In a pane that is
     * invisible. In a cell the box collapsed to the longest line of prose: 132px inside the 238px it
     * had been given, with every word in the card inside it broken one letter to a line.
     *
     * An embedded document is an **editor** now rather than a rendering (ADR 0083), so the element
     * measured is the editor's host. The question is the same one and it is still worth asking of
     * whatever is drawn in there: a page embedded in a cell takes the width the cell gives it.
     *
     * Measured against the parent rather than against a number, because the number is whatever the
     * column happened to give it.
     */
    test("fills the box it is given when a document is embedded in a cell", async ({ page }) => {
        const stamp = Date.now();
        const inner = `Embedded page ${stamp}`;
        await signIn(page);
        await createDocument(page, inner);
        await type(page, "# Sync\nSome words here\n");

        await createDocument(page, `Holder ${stamp}`);
        await type(page, "/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const cell = shown(page).locator('td[data-cell="1-1"]').first();
        await expect(cell).toBeVisible({ timeout: 20_000 });

        const box = (await cell.boundingBox())!;
        await dragRowToPoint(page, inner, box.x + box.width / 2, box.y + 8);

        const rendered = cell.locator(".cm-note-host, .note-markdown").first();
        await expect(rendered).toBeVisible({ timeout: 20_000 });
        const fills = await rendered.evaluate((element) => {
            const parent = element.parentElement!;
            const style = getComputedStyle(parent);
            const available =
                parent.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            return { width: element.getBoundingClientRect().width, available };
        });
        expect(fills.width, "the rendered page takes the width it was given").toBeGreaterThan(fills.available - 2);
    });

    /**
     * **A card dragged off the page and into a cell of the table on it.**
     *
     * Reported on 2026-08-26, after the cell became a drop target for the sidebar: "I can still not
     * drag a block like an embed into a table". It did nothing at all, and the two reasons were both
     * about a page being sure a drag inside it is its own.
     *
     * The page claims `dragover` and `drop` in the **capture** phase while one of its blocks is in the
     * air — which is right over its own text, and wrong over an embedded container, which can take a
     * container exactly as the page can. So the drop was reordered to where it already was, and the
     * cell never saw it.
     *
     * And the drag was hijacked before that: `dragstart` was read off `event.target`, which is
     * retargeted at every shadow boundary, so a drag starting anywhere inside the table arrived as a
     * drag of the table itself. Dragged by the **caption** here on purpose — the strip the shell draws
     * is the part of a card that is chrome, and `data-note-embed-grip` is what says so.
     *
     * And a fourth way for the card to vanish, about one run in eight until 2026-09-02, that was not in
     * the browser at all: the cell wrote the embed, the page let the card go, the table remounted and
     * re-opened its document, and the server answered that re-subscribe with a snapshot taken
     * *before* the update flushed on the same socket a millisecond earlier — the gateway ran every
     * frame as a task of its own. `ws/gateway.ts` now takes a socket's sync frames in order, and
     * `crdt.integration.test.ts` sends the three frames back to back.
     */
    test("drops a card from the page into a cell of the table below it", async ({ page }) => {
        const stamp = Date.now();
        const dropped = `Into a cell ${stamp}`;
        await seedDirectory(dropped);
        await signIn(page);
        await createDocument(page, `Into a cell ${stamp}`);
        await expect(row(page, dropped)).toBeVisible();

        // The card in the page. The middle of the view, deliberately: near a pane's edge the shell
        // splits the layout and opens it there instead (§6.3).
        await type(page, "Intro");
        const view = (await shown(page).getByTestId("document-view").first().boundingBox())!;
        await dragRowToPoint(page, dropped, view.x + view.width / 2, view.y + view.height / 2);
        await expect(content(page).locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        // And the table under it.
        await content(page).locator(".cm-line").last().click();
        await page.keyboard.press("End");
        await page.keyboard.type("/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const cell = shown(page).locator('td[data-cell="1-1"]').first();
        await expect(cell).toBeVisible({ timeout: 20_000 });
        // The cell's **editor**, not just its `<td>`. A cell is a document of its own (ADR 0072) and
        // the thing that takes a drop is the editor inside it; the box is drawn a beat before that
        // editor exists, and a card dropped into the gap is let go of by the page and taken by
        // nobody — it does not land somewhere wrong, it disappears.
        await expect(cell.locator(".cm-content").first()).toBeVisible({ timeout: 20_000 });

        const caption = content(page).locator(".cm-note-embed-block [data-note-embed-grip]").first();
        const from = (await caption.boundingBox())!;
        const box = (await cell.boundingBox())!;
        await dragPointToPoint(
            page,
            { x: from.x + from.width / 2, y: from.y + from.height / 2 },
            { x: box.x + box.width / 2, y: box.y + 8 }
        );

        await expect(cell.locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });
        // One drag, one outcome: nothing opened a tab behind it. And the card **left the page** — a
        // block moves within one page and a cell of a table on it is that page (ADR 0012), so what is
        // left up there is the table alone. It used to be two: the announcement that lets the source
        // go was disarmed by `dragend` a moment before it arrived, and every move was a copy.
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        await expect(content(page).locator("> .cm-note-embed-block")).toHaveCount(1);
    });

    /**
     * **A card moves within a page**, whichever of its editors it starts and ends in (ADR 0012).
     *
     * The rule is one sentence — a block dropped somewhere else on the same page is moved, and one
     * dropped on a different page is embedded there and left alone — and the page in question has a
     * dozen editors in it since a cell became a document (ADR 0072). All three legs below were copies
     * when this was written, reported on 2026-08-28 as "dragging an embed from the document into a
     * table copies again, same about dragging out or dragging to another cell", and they were three
     * different faults wearing one symptom:
     *
     * - **The announcement outlived its arming.** The editor that takes a block says so on `document`
     *   *after* the platform has agreed to the embed, because saying it first deleted the block before
     *   it had arrived anywhere. By then `dragend` has fired — the order is `drop`, `dragend`, then the
     *   announcement — and the source had disarmed itself on it. It now holds the arming until the
     *   next drag, which the payload's `dragId` makes safe.
     * - **The cell read an empty payload.** `<td>`'s own drop handler reached for `dataTransfer` after
     *   the same await, where `getData` answers the empty string and no error.
     * - **Two cells of a table are on the same page and did not know it.** "The same page" was asked
     *   as "is one of these inside the other", and two cells are siblings in one shadow root.
     */
    test("moves a card between cells, and back out onto the page", async ({ page }) => {
        const stamp = Date.now();
        const moved = `Moves about ${stamp}`;
        await seedDirectory(moved);
        await signIn(page);
        await createDocument(page, `Moves about ${stamp}`);
        await expect(row(page, moved)).toBeVisible();

        await type(page, "Intro\n/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const cell = (index: string) => shown(page).locator(`td[data-cell="${index}"]`).first();
        await expect(cell("1-0")).toBeVisible({ timeout: 20_000 });

        // Into a cell, from the sidebar. Nothing is moved by this one: the tree keeps its row.
        const first = (await cell("1-0").boundingBox())!;
        await dragRowToPoint(page, moved, first.x + first.width / 2, first.y + 8);
        await expect(cell("1-0").locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        // Cell to cell.
        const grip = (index: string) => cell(index).locator(".cm-note-embed-block [data-note-embed-grip]").first();
        let from = (await grip("1-0").boundingBox())!;
        const third = (await cell("1-2").boundingBox())!;
        await dragPointToPoint(
            page,
            { x: from.x + from.width / 2, y: from.y + from.height / 2 },
            { x: third.x + third.width / 2, y: third.y + 8 }
        );
        await expect(cell("1-2").locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });
        await expect(cell("1-0").locator(".cm-note-embed-block")).toHaveCount(0);

        // And out of the cell onto the page's own text. The **last** line, well inside the pane: a
        // drop within a tenth of an edge splits the layout instead (§6.3).
        await content(page).locator("> .cm-line").last().click();
        await page.keyboard.press("End");
        await page.keyboard.type("\nTail of the page");
        const tail = (await content(page).locator("> .cm-line").last().boundingBox())!;
        from = (await grip("1-2").boundingBox())!;
        await dragPointToPoint(
            page,
            { x: from.x + from.width / 2, y: from.y + from.height / 2 },
            { x: tail.x + tail.width / 2, y: tail.y + tail.height / 2 }
        );
        // The table and the card that has just left it, and the cell it came from is empty.
        await expect(content(page).locator("> .cm-note-embed-block")).toHaveCount(2, { timeout: 15_000 });
        await expect(cell("1-2").locator(".cm-note-embed-block")).toHaveCount(0);
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
    });

    /**
     * **One promise on screen at a time**, and none once the gesture is over.
     *
     * Reported on 2026-08-28 with a picture of three of them: "sometimes lots of these insertion
     * positions can exist at once, in particular when dragging something in a table". A page is many
     * editors — every cell is a document (ADR 0072) — and each drew its own rule and was supposed to
     * take it down again. Both notices it relied on are missing at exactly the boundaries a drag
     * crosses: `dragleave` never arrives when the pointer leaves over a **card** (the widget ignores
     * events, so CodeMirror drops them), and `dragend` fires only on the element the drag started
     * from, so every other editor keeps its rule after the drop.
     *
     * The crawl is the test, because a single stop cannot see the fault: the stale rules are behind
     * the pointer, in editors it has already left.
     */
    test("shows one insertion rule at a time, wherever the pointer goes", async ({ page }) => {
        const stamp = Date.now();
        const above = `One rule above ${stamp}`;
        const inCell = `One rule cell ${stamp}`;
        await seedDirectory(above);
        await seedDirectory(inCell);
        await signIn(page);
        await createDocument(page, `One rule ${stamp}`);
        await expect(row(page, inCell)).toBeVisible();

        // The page from the report: a card, a table under it, and a card inside one of its cells.
        await type(page, "Intro");
        const view = (await shown(page).getByTestId("document-view").first().boundingBox())!;
        await dragRowToPoint(page, above, view.x + view.width / 2, view.y + view.height / 2);
        await expect(content(page).locator("> .cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        await content(page).locator("> .cm-line").last().click();
        await page.keyboard.press("End");
        await page.keyboard.type("/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const cell = (index: string) => shown(page).locator(`td[data-cell="${index}"]`).first();
        await expect(cell("1-0")).toBeVisible({ timeout: 20_000 });

        const first = (await cell("1-0").boundingBox())!;
        await dragRowToPoint(page, inCell, first.x + first.width / 2, first.y + 8);
        await expect(cell("1-0").locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        // Every rule anywhere in the view, whichever editor drew it: the locator pierces the shadow
        // roots the cells live in, which is the only way to count what a person sees.
        const rules = shown(page).locator(".cm-note-block-drop-before, .cm-note-block-drop-after");
        const second = (await cell("1-1").boundingBox())!;
        const third = (await cell("1-2").boundingBox())!;
        const table = (await content(page).locator("> .cm-note-embed-block").last().boundingBox())!;
        const card = (await content(page).locator("> .cm-note-embed-block").first().boundingBox())!;
        const rail = (await page.getByTestId("side-rail").boundingBox())!;
        const stops: { name: string; at: { x: number; y: number }; rules: number }[] = [
            {
                name: "the cell it came from",
                at: { x: first.x + first.width / 2, y: first.y + first.height - 4 },
                rules: 1
            },
            { name: "the next cell", at: { x: second.x + second.width / 2, y: second.y + 6 }, rules: 1 },
            { name: "the third cell", at: { x: third.x + third.width / 2, y: third.y + third.height / 2 }, rules: 1 },
            { name: "the table's top strip", at: { x: table.x + table.width / 2, y: table.y + 3 }, rules: 1 },
            { name: "the card above it", at: { x: card.x + card.width / 2, y: card.y + card.height - 6 }, rules: 1 },
            // Off the page entirely: nobody is promising anything, so nothing is promised.
            { name: "the sidebar", at: { x: rail.x + rail.width / 2, y: rail.y + rail.height / 2 }, rules: 0 },
            { name: "the third cell again", at: { x: third.x + third.width / 2, y: third.y + 6 }, rules: 1 }
        ];

        const grip = cell("1-0").locator(".cm-note-embed-block [data-note-embed-grip]").first();
        const from = (await grip.boundingBox())!;
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
        await page.mouse.down();
        for (const stop of stops) {
            // Two moves at every stop, as everywhere: the first may only start the drag.
            await page.mouse.move(stop.at.x, stop.at.y, { steps: 6 });
            await page.mouse.move(stop.at.x + 1, stop.at.y, { steps: 2 });
            await expect(rules, `over ${stop.name}`).toHaveCount(stop.rules);
        }
        await page.mouse.up();

        // The drop still lands where the last rule promised, and takes none of them with it.
        await expect(cell("1-2").locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });
        await expect(cell("1-0").locator(".cm-note-embed-block")).toHaveCount(0);
        await expect(rules).toHaveCount(0);
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
    });

    /**
     * **The space between two cards is somewhere a block can land.**
     *
     * Reported on 2026-08-28: "I have an embed directly above a table, it seems like I am not able to
     * drag another embed between the table and the embed". Between them there is nothing but card, and
     * a card was dead to this page in two separate ways.
     *
     * `EmbedWidget.ignoreEvent()` is true — what happens inside an embedded container is that
     * container's business — and CodeMirror takes that at the door: `eventBelongsToEditor` drops any
     * event that came out of such a widget, so the page's own `dragover` never ran anywhere near one.
     * Nothing offered anything and nothing prevented the default, so the drop fell through to the
     * shell, which opened what was dropped **in a new tab**. Hence the tab count here.
     *
     * And the promise could not have been drawn even once it was made: the rule is a line decoration,
     * a block embed's line is *replaced* by a widget, and there is no `.cm-line` for the class to land
     * on. `block-rule.ts` puts it on the card instead, which is what the mid-drag assertion is about —
     * a drop that works with no indicator is a drop nobody makes.
     */
    test("takes a container dropped between a card and the table under it", async ({ page }) => {
        const stamp = Date.now();
        const above = `Gap above ${stamp}`;
        const dropped = `Gap between ${stamp}`;
        await seedDirectory(above);
        await seedDirectory(dropped);
        await signIn(page);
        await createDocument(page, `Gaps ${stamp}`);
        await expect(row(page, dropped)).toBeVisible();

        await type(page, "Intro");
        const view = (await shown(page).getByTestId("document-view").first().boundingBox())!;
        await dragRowToPoint(page, above, view.x + view.width / 2, view.y + view.height / 2);
        await expect(content(page).locator("> .cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        await content(page).locator("> .cm-line").last().click();
        await page.keyboard.press("End");
        await page.keyboard.type("/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        await expect(shown(page).locator("td[data-cell]").first()).toBeVisible({ timeout: 20_000 });

        // The top of the table's own block, which is the air between the two cards.
        const table = (await content(page).locator("> .cm-note-embed-block").last().boundingBox())!;
        const target = { x: table.x + table.width / 2, y: table.y + 3 };
        const source = (await row(page, dropped).boundingBox())!;
        await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
        await page.mouse.down();
        // Shift: an embed, which is what draws a rule between blocks — a plain drop is a reference.
        await page.keyboard.down("Shift");
        // Two moves, as everywhere: the first starts the drag and dispatches nothing.
        await page.mouse.move(target.x, target.y, { steps: 10 });
        await page.mouse.move(target.x, target.y, { steps: 3 });
        // The promise, drawn on the card the block would land above.
        await expect(shown(page).locator(".cm-note-embed-block.cm-note-block-drop-before")).toHaveCount(1);
        await page.mouse.up();
        await page.keyboard.up("Shift");

        await expect(content(page).locator("> .cm-note-embed-block")).toHaveCount(3, { timeout: 15_000 });
        // Between the two, and not opened in a tab of its own.
        await expect(content(page).locator("> .cm-note-embed-block").nth(1).getByText(dropped)).toBeVisible();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
    });

    /**
     * **A word dragged between two of a page's editors, and the space it can be dropped in.**
     *
     * Two reports, one gesture. "I can drag text, but the target area is insufficient: the whole cell
     * should act as target" — a row is as tall as its tallest cell, so most of a cell is space below
     * its text, and none of it reached the editor. Then, once it did: "it shows the cursor but not the
     * blue line", and "moving it inside a table copies it there instead of moving, same for moving out
     * of table".
     *
     * The line and the position are one thing: the cell hands the drag to its own editor
     * (`offerTextDrag`), so CodeMirror's `dropCursor` says where the text would land and its own
     * `posAtCoords` puts it there — the whole box, one answer, no second implementation of "where".
     *
     * The move is the other. `inputState.draggedContent` is private to the view that started the drag,
     * so between two views CodeMirror can only copy; ADR 0012 gives the drag an id and has the editor
     * that takes it announce that id, so the one that lost the text deletes its range.
     *
     * Sampled **while the drag is in the air**, top to bottom of an empty cell, because the report was
     * about a line that appeared and vanished again as the pointer moved.
     */
    test("moves a word into the space under another cell's text", async ({ page }) => {
        const stamp = Date.now();
        const filler = `Tall row ${stamp}`;
        await seedDirectory(filler);
        await signIn(page);
        await createDocument(page, `Word into a cell ${stamp}`);
        await expect(row(page, filler)).toBeVisible();

        // A line of prose above the table, because the last drag below lands on it: the page is the
        // third editor in this test and a word can be dragged out to it.
        await type(page, "Onpage\n/table");
        const command = page.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
        await expect(command).toBeVisible({ timeout: 10_000 });
        await command.click();
        const cell = (index: string) => shown(page).locator(`td[data-cell="${index}"]`).first();
        await expect(cell("1-0")).toBeVisible({ timeout: 20_000 });

        // A word in the first cell, and a card in the third so that the row is tall enough to have a
        // dead space at all.
        await cell("1-0").locator(".cm-line").first().click();
        await page.keyboard.type("Dragme");
        const third = (await cell("1-2").boundingBox())!;
        await dragRowToPoint(page, filler, third.x + third.width / 2, third.y + 8);
        await expect(cell("1-2").locator(".cm-note-embed-block")).toHaveCount(1, { timeout: 15_000 });

        /**
         * Pressing at the **left edge** of the word rather than in the middle of it. A synthesized
         * press inside a selection re-anchors it where it lands, so a grab in the middle drags the
         * back half of the word — "agme", measured — and the test would be about that instead.
         */
        const grab = async (index: string): Promise<{ x: number; y: number }> => {
            const line = cell(index).locator(".cm-line").first();
            await line.click();
            await page.keyboard.press("Control+a");
            const box = (await line.boundingBox())!;
            return { x: box.x + 2, y: box.y + box.height / 2 };
        };
        const under = async (index: string): Promise<{ x: number; y: number }> => {
            const box = (await cell(index).boundingBox())!;
            return { x: box.x + box.width / 2, y: box.y + box.height - 20 };
        };

        // Out of one cell and down the empty one beside it, watching the line the whole way.
        const box = (await cell("1-1").boundingBox())!;
        const from = await grab("1-0");
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        // One long move first: it is what starts the drag, where a short one from the press is still
        // read as extending the selection.
        await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.9, { steps: 10 });
        for (const fraction of [0.9, 0.7, 0.5, 0.3, 0.15]) {
            const y = box.y + box.height * fraction;
            await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
            await page.mouse.move(box.x + box.width / 2, y, { steps: 2 });
            await expect(cell("1-1").locator(".cm-dropCursor")).toHaveCount(1);
        }
        await page.mouse.up();

        // It landed, and it *left*: a drag between two editors of one page is a move like any other.
        await expect(cell("1-1").locator(".cm-line")).toHaveText(["Dragme"], { timeout: 10_000 });
        await expect(cell("1-0").locator(".cm-line")).toHaveText([""]);

        // And out of a cell into its own space, which CodeMirror would call a move on its own: the
        // word is there once, not twice.
        await dragPointToPoint(page, await grab("1-1"), await under("1-1"));
        await expect(cell("1-1").locator(".cm-line")).toHaveText(["Dragme"], { timeout: 10_000 });

        // Out of the table altogether, onto the line of prose above it. The page is a third editor and
        // the answer is the same one.
        const target = (await content(page).locator(".cm-line").first().boundingBox())!;
        await dragPointToPoint(page, await grab("1-1"), {
            x: target.x + target.width - 4,
            y: target.y + target.height / 2
        });
        await expect(content(page).locator(".cm-line").first()).toHaveText("OnpageDragme", { timeout: 10_000 });
        await expect(cell("1-1").locator(".cm-line")).toHaveText([""]);

        /**
         * And back the other way, which is the direction that catches a drop being taken **twice**.
         *
         * The page offers the margin around its own content to a text drag as well, and an embedded
         * container is not inside its host editor's `contentDOM` as far as `contains()` is concerned —
         * so a drop into a cell reaches the page looking exactly like a drop in the margin beside the
         * table. Measured before `marginText` learnt to check `defaultPrevented`: the word landed in
         * the cell, the page deleted it from where it came from, and then the page put it back at
         * whatever position the pointer mapped to out there.
         *
         * The line break travels with the line — `Shift+End` on a line followed by an embed selects
         * through it, and Chromium's own `text/plain` for a whole line ends in one either way — so the
         * cell gains an empty second line and only its first is asserted. The page is checked by what
         * it no longer has, over its **own** lines: a locator sees into every shadow root on the way
         * down, so an unscoped one would find the word again in the cell it just landed in.
         */
        const prose = content(page).locator(".cm-line").first();
        await prose.click();
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+End");
        const word = (await prose.boundingBox())!;
        await dragPointToPoint(page, { x: word.x + 2, y: word.y + word.height / 2 }, await under("1-0"));
        await expect(cell("1-0").locator(".cm-line").first()).toHaveText("OnpageDragme", { timeout: 10_000 });
        await expect(content(page).locator("> .cm-line").filter({ hasText: "OnpageDragme" })).toHaveCount(0);
    });

    /**
     * A markdown link to a container is drawn as the badge it names (ADR 0176).
     *
     * `[Trip plan](/c/019ff…)` reaches a page by every road that does not go through the editor's own
     * gestures — a URL pasted out of the address bar, a mirrored message whose embed left the building
     * as a link, and for one day the agent, which ADR 0159 told to write links instead of references.
     * Drawn as a link, each one reads as "some underlined text that goes somewhere", which is what was
     * reported on 2026-09-16 and is what this asserts is no longer true.
     *
     * The reveal is the half no unit test can reach: `lineIsActive` requires the view to be focused,
     * which is view state jsdom does not have. `packages/editor-document/test/container-link-widget`
     * has the rest.
     */
    test("draws a link to a container as a badge, and gives the source back to edit", async ({ page }) => {
        const stamp = Date.now();
        const target = `Link target ${stamp}`;
        const admin = await adminApi();
        const targetId = await createContainer(admin, await testsRootId(admin), "directory", target);
        await admin.api.dispose();

        await signIn(page);
        await createDocument(page, `Links ${stamp}`);

        // Inserted rather than typed: the editor closes `[` and `(` as they are typed. The blank line
        // matters — a paragraph reveals *whole* (`editor/active.ts`), so a second line in this one
        // would keep the link's source on screen wherever the caret went.
        await focusEditor(page);
        await page.keyboard.insertText(`Everything is filed under [${target}](/c/${targetId}) today.`);
        await page.keyboard.press("Enter");
        await page.keyboard.press("Enter");
        await page.keyboard.insertText("A second paragraph, so the caret leaves the link's own.");

        const badge = shown(page).getByTestId("note-reference").first();
        await expect(badge).toBeVisible({ timeout: 15_000 });
        await expect(badge).toContainText(target);
        // No underline left behind, and no card: a badge mounts nothing.
        await expect(shown(page).locator(".cm-note-link")).toHaveCount(0);
        await expect(shown(page).locator(".cm-note-embed-block")).toHaveCount(0);

        // The source comes back when the caret enters the badge's paragraph — beside the badge, not
        // on it, because a click on a badge opens the container it names.
        await content(page)
            .locator("> .cm-line")
            .first()
            .click({ position: { x: 5, y: 5 } });
        await expect(content(page).locator("> .cm-line").first()).toContainText(`(/c/${targetId})`, {
            timeout: 10_000
        });
    });

    /**
     * A **bare** container URL is the same badge, and a bare URL to anywhere else is its own text.
     *
     * The second half is a defect this found rather than caused: a bare URL is a lone `URL` node with
     * no label in front of it, `HIDDEN_MARKS` hid it like the tail of a `[label](url)`, and every bare
     * URL in every document was therefore an empty gap. `Bare https://example.com/x here.` drew as
     * `Bare  here.` (ADR 0176).
     */
    test("draws a bare container URL as a badge, and a bare external URL as itself", async ({ page }) => {
        const stamp = Date.now();
        const target = `Bare target ${stamp}`;
        const admin = await adminApi();
        const targetId = await createContainer(admin, await testsRootId(admin), "directory", target);
        await admin.api.dispose();

        await signIn(page);
        await createDocument(page, `Bare ${stamp}`);

        const origin = new URL(page.url()).origin;
        await focusEditor(page);
        await page.keyboard.insertText(`Filed under ${origin}/c/${targetId} today.`);
        await page.keyboard.press("Enter");
        await page.keyboard.press("Enter");
        await page.keyboard.insertText("Bare https://example.com/guide here.");
        await page.keyboard.press("Enter");
        await page.keyboard.press("Enter");
        await page.keyboard.insertText("After.");

        const badge = shown(page).getByTestId("note-reference").first();
        await expect(badge).toBeVisible({ timeout: 15_000 });
        await expect(badge).toContainText(target);
        // The container's URL is gone from the text; the external one is still all there.
        await expect(content(page)).not.toContainText(`/c/${targetId}`);
        await expect(content(page)).toContainText("Bare https://example.com/guide here.");
    });

    /** A link to anywhere else is still a link — the rule above is about this instance's `/c/` only. */
    test("leaves a link that is not to a container alone", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Outside ${Date.now()}`);

        await focusEditor(page);
        await page.keyboard.insertText("Read [the guide](https://example.com/guide) first.");
        await page.keyboard.press("Enter");
        await page.keyboard.press("Enter");
        await page.keyboard.insertText("After.");

        await expect(shown(page).locator(".cm-note-link").first()).toBeVisible({ timeout: 15_000 });
        await expect(shown(page).getByTestId("note-reference")).toHaveCount(0);
        // A label still stands in for its url, which is what makes a link a link.
        await expect(content(page)).not.toContainText("https://example.com/guide");
        await expect(content(page)).toContainText("Read the guide first.");
    });

    /** `/reference` searches from inside the menu and leaves a badge, not a card (§7.1). */
    test("references another container from the slash menu", async ({ page }) => {
        const stamp = Date.now();
        await seedDirectory(`Ref target ${stamp}`);
        await signIn(page);
        await createDocument(page, `Refs ${stamp}`);

        await type(page, `See /reference Ref target ${stamp}`);
        // The index is written by a queued job, so the row may not be findable for a moment. Typing
        // is what re-runs the search, and a repeated space-and-back is the cheapest way to do it.
        const option = page.locator(".cm-tooltip-autocomplete li", { hasText: `Ref target ${stamp}` });
        await expect(async () => {
            await page.keyboard.press("Space");
            await page.keyboard.press("Backspace");
            await expect(option).toHaveCount(1, { timeout: 1500 });
        }).toPass({ timeout: 20_000 });
        await option.click();

        const badge = shown(page).getByTestId("note-reference").first();
        await expect(badge).toBeVisible();
        await expect(badge).toContainText(`Ref target ${stamp}`);
        // A badge, not an embedded container: nothing of the directory itself is mounted.
        await expect(shown(page).locator(".cm-note-embed-block")).toHaveCount(0);
    });

    /**
     * `:tada:` is the source — it is what a RocketChat composer sends — and 🎉 is what is drawn, except
     * on the line being edited, which shows the shortcode like it shows a heading's `##`.
     */
    test("completes an emoji after a colon and draws it once the line is left", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Emoji ${Date.now()}`);

        await type(page, "Shipped :tad");
        const option = page.locator(".cm-tooltip-autocomplete li", { hasText: ":tada:" }).first();
        await expect(option).toBeVisible();
        await expect(option.locator(".cm-note-emoji-option")).toHaveText("🎉");
        // `:tada:` is already offered at `:ta`, so it is visible before the `d` has re-queried the list —
        // and CodeMirror refuses an accept within `interactionDelay` (75ms) of the list changing, so
        // Enter pressed straight away is a newline. A person pauses to read the menu; so does this.
        await expect(option).toHaveAttribute("aria-selected", "true");
        await page.waitForTimeout(150);
        await page.keyboard.press("Enter");

        const first = content(page).locator(".cm-line").first();
        await expect(first).toHaveText("Shipped :tada:");
        await expect(first.locator(".cm-note-emoji")).toHaveCount(0);

        // A paragraph reveals whole (`active.ts`), so leaving it takes a blank line, not a line break.
        await page.keyboard.press("Enter");
        await page.keyboard.press("Enter");
        await page.keyboard.type("next");
        await expect(first.locator(".cm-note-emoji")).toHaveText("🎉");
        await expect(first).toHaveText("Shipped 🎉");
    });

    /**
     * **An embed asks for its container; it does not wait to be told about it** (ADR 0135).
     *
     * `/table` creates a container and writes the embed for it into the document in the same
     * keystroke, and the two reach another window of the same account by different roads: the text on
     * the document's sync, the row on the change feed. When the text wins, the card is drawn about a
     * container this window has not been told about.
     *
     * Under ADR 0135 that was answered out of the copy, so the honest answer to "is this shared with
     * me" was *no* — reported once, on mount, and left on screen until the tab was reloaded. This
     * test asserted that refusal appeared and then cleared. ADR 0135 took the full copy away: a
     * container reached by id is fetched when somebody asks for it, so the card resolves over HTTP
     * and the refusal has no moment to exist in. Keeping the old assertion would have meant keeping
     * a placeholder alive to be asserted on.
     *
     * The ordering is still made deterministic rather than waited for: this window holds every
     * container frame that follows its copy for fifteen seconds, which is the same race with the
     * volume turned up. **The assertion's timeout is well inside that hold on purpose** — the card
     * that appears cannot have been drawn from the pushed row, because the pushed row is not there
     * yet.
     */
    test("draws an embed in a second window whose container is still on its way", async ({ browser }) => {
        test.setTimeout(90_000);
        const first = await browser.newContext();
        const second = await browser.newContext();
        const pageOne = await first.newPage();
        const pageTwo = await second.newPage();

        try {
            const title = `Late embed ${Date.now()}`;
            await signIn(pageOne);
            await createDocument(pageOne, title);
            await type(pageOne, "One writes here.\n");
            // Not a second `type`: that clicks the first line to focus, which would put the caret in
            // the middle of a sentence, and a slash command only opens at the start of an empty one.

            await pageTwo.addInitScript(holdContainerFrames, 15_000);
            await signIn(pageTwo);
            await openFixtures(pageTwo, title);
            (await shownRow(pageTwo, title)).click();
            await expect(shown(pageTwo).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
            await expect(content(pageTwo)).toContainText("One writes here.", { timeout: 15_000 });

            await pageOne.keyboard.type("/table");
            const command = pageOne.locator(".cm-tooltip-autocomplete li", { hasText: "Table" }).first();
            await expect(command).toBeVisible({ timeout: 10_000 });
            await command.click();
            await expect(shown(pageOne).locator("td[data-cell]").first()).toBeVisible({ timeout: 20_000 });

            // The text has arrived and the row is still held back — and the card is a table anyway,
            // fetched by the id the embed names. Ten seconds against a fifteen-second hold: what is
            // on screen cannot have come from the pushed row.
            await expect(shown(pageTwo).locator("td[data-cell]").first()).toBeVisible({ timeout: 10_000 });

            // And at no point the refusal, which is what a reader used to see and go on seeing.
            await expect(shown(pageTwo).getByTestId("embed-denied")).toHaveCount(0);
        } finally {
            await first.close();
            await second.close();
        }
    });

    test("shows two people editing one document, with cursors", async ({ browser }) => {
        test.setTimeout(60_000);
        const first = await browser.newContext();
        const second = await browser.newContext();
        const pageOne = await first.newPage();
        const pageTwo = await second.newPage();

        try {
            const title = `Shared ${Date.now()}`;
            await signIn(pageOne);
            await createDocument(pageOne, title);
            await type(pageOne, "One writes here.\n");

            await signIn(pageTwo);
            // The second context has never asked for this level: the sidebar fetches a level when it
            // is opened, and this document was made in the other context after that.
            await openFixtures(pageTwo, title);
            await row(pageTwo, title).click();
            await expect(pageTwo.getByTestId("document-view")).toBeVisible({ timeout: 15_000 });
            // The CRDT, not a reload: the second tab never asked for the text over REST.
            await expect(content(pageTwo)).toContainText("One writes here.", { timeout: 15_000 });

            await type(pageTwo, "Two writes here.\n");
            await expect(content(pageOne)).toContainText("Two writes here.", { timeout: 15_000 });

            // Presence is ephemeral and travels on its own channel; the cursor layer is what proves
            // the `presence` channel finally has a consumer.
            const caret = pageOne.locator("[data-slot=note-editor] .loro-cursor").first();
            await expect(caret).toBeVisible({ timeout: 15_000 });

            /**
             * **Whose caret it is comes from the platform**, not from a name the editor carried.
             *
             * Asserted in the **second** window, which is the half that was broken, and the half an
             * assertion in the first window cannot see. `loro-codemirror` published the name once —
             * the first time that peer moved its caret — and the presence channel retains a peer's
             * *last* state and hands that to whoever subscribes next (ADR 0075). So the name reached
             * anybody who was already watching, and never reached anybody who arrived afterwards:
             * every colleague who had started typing before you opened the document was labelled
             * `"unknown"`, for ever, which is exactly the shape of the report.
             *
             * `PresencePeer` arrives with `displayName` filled in by the server from the session
             * behind the socket, so there is nothing to miss and nothing to arrive late.
             */
            const caretOnTwo = pageTwo.locator("[data-slot=note-editor] .loro-cursor").first();
            await expect(caretOnTwo).toBeVisible({ timeout: 15_000 });
            await expect
                .poll(
                    async () => caretOnTwo.evaluate((node) => getComputedStyle(node).getPropertyValue("--name").trim()),
                    { timeout: 15_000 }
                )
                .toBe(`"${adminName}"`);

            /**
             * **And it is where the caret is, not one character behind it.**
             *
             * A caret travels as a Loro `Cursor`, anchored to a character; the old plugin resolved it
             * to an offset once, when the frame arrived. Presence leads the document on the first
             * keystroke of a burst — a 50 ms leading-edge throttle against a 5 ms debounce
             * (`lib/document.ts`) — so it was routinely resolved against a document one character
             * short and left there. It is resolved when it is drawn now, so the character arriving is
             * itself what puts it right.
             *
             * Measured against the end of the line rather than by eye: the caret's left edge is where
             * a range collapsed at the end of the text is, and *not* where one collapsed a character
             * earlier is.
             */
            const marker = `zzq${Date.now()}`;
            // At the very end of the document, so "where the caret is" and "the end of the last line"
            // are the same place and the measurement below has one unambiguous subject.
            await focusEditor(pageTwo);
            await pageTwo.keyboard.press("Control+End");
            await pageTwo.keyboard.type(marker);
            await expect(content(pageOne)).toContainText(marker, { timeout: 15_000 });
            const ends = await content(pageOne).evaluate((node) => {
                const lines = node.querySelectorAll(".cm-line");
                const line = lines[lines.length - 1] ?? lines[0]!;
                const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
                let last: Text | undefined;
                while (walker.nextNode()) {
                    last = walker.currentNode as Text;
                }
                if (!last) {
                    return undefined;
                }
                const at = (offset: number): number => {
                    const range = document.createRange();
                    range.setStart(last, offset);
                    range.setEnd(last, offset);
                    return range.getBoundingClientRect().left;
                };
                return { end: at(last.length), previous: at(Math.max(0, last.length - 1)) };
            });
            expect(ends, "the last line of the document must hold text to measure against").toBeTruthy();
            // `boundingBox()` answers `null` for the caret — it is a two-pixel bar in a layer the
            // pointer cannot reach — so its rectangle is read in the page instead.
            await expect
                .poll(
                    async () =>
                        Math.round((await caret.evaluate((node) => node.getBoundingClientRect().left)) - ends!.end),
                    { timeout: 15_000 }
                )
                .toBe(0);
            // The oracle discriminates: one character back is a different place on the line.
            expect(Math.round(ends!.end - ends!.previous)).toBeGreaterThan(2);
        } finally {
            await first.close();
            await second.close();
        }
    });

    test("carries an embed through a copy-paste into another document", async ({ page, context }) => {
        await context.grantPermissions(["clipboard-read", "clipboard-write"]);

        const stamp = Date.now();
        const source = `Source ${stamp}`;
        const destination = `Destination ${stamp}`;
        const embedTarget = `Embedded directory ${stamp}`;
        // Seeded before the sidebar loads, so the picker has it in the tree it filters.
        await seedDirectory(embedTarget);

        await signIn(page);
        await createDocument(page, source);
        await createDocument(page, destination);

        await row(page, source).click();
        await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
        await type(page, "Before the embed\n");

        // The slash command, the shell's container picker and a cross-plugin embed in one gesture:
        // what gets embedded is a *directory*, rendered by a different plugin inside this one.
        await page.keyboard.type("/embed");
        await page.getByText("Embed a container").click();
        const picker = page.getByRole("dialog");
        await expect(picker).toBeVisible();
        await picker.getByLabel("Search containers").fill(embedTarget);
        // A folder is walked into, not chosen by the click; what answers is the row naming where the
        // picker is standing. See `ContainerQuickPick.vue`.
        await picker.locator("[data-slot=picker-option]").first().click();
        await picker.getByTestId("picker-confirm").click();

        // The cursor is left inside the embed's own line, where live preview shows source, not a
        // widget. Moving off it is what makes the embed render — which is the behaviour under test.
        await page.keyboard.press("Enter");

        const embedded = content(page).locator("[data-note-embed]").first();
        await expect(embedded).toBeVisible({ timeout: 15_000 });
        const target = await embedded.getAttribute("data-note-embed");
        await expect(shown(page).getByTestId("directory-view").first()).toBeVisible({ timeout: 15_000 });

        await focusEditor(page);
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Control+c");

        await row(page, destination).click();
        await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
        await focusEditor(page);
        await page.keyboard.press("Control+v");

        // The same target container, in a different document: the reference round-tripped, not a
        // copy of what it pointed at.
        await expect(content(page).locator(`[data-note-embed="${target}"]`).first()).toBeVisible({
            timeout: 15_000
        });
        await expect(content(page)).toContainText("Before the embed");
    });

    /**
     * A picture, at the size of the window (§3.3).
     *
     * The wiring under this is one composed `CustomEvent` — the editor's image widget dispatches it,
     * and the shell listens for it at the document — so the assertion that matters is that a click
     * *inside a plugin's shadow root* reaches a viewer drawn *outside* it. Everything else about the
     * viewer is unit-tested; a shadow boundary is not something a unit test can be wrong about
     * quietly.
     *
     * `/favicon.svg` because it is a real image on this origin: `data:` URLs are refused at the AST
     * (`editor-model/urls.ts`), and a broken picture would not prove the click landed on one.
     */
    test("opens a picture in a document at the size of the window", async ({ page }) => {
        const title = `Pictures ${Date.now()}`;
        await signIn(page);
        await createDocument(page, title);

        // The line the caret is on shows its source, so the caret has to leave for the widget to draw.
        await type(page, "![The mark](/favicon.svg)\n");
        const picture = content(page).locator("img.cm-note-image").first();
        await expect(picture).toBeVisible({ timeout: 15_000 });

        await picture.click();
        const viewer = page.locator("[data-slot=image-preview]");
        await expect(viewer).toBeVisible();
        await expect(viewer.getByTestId("image-preview-image")).toHaveAttribute("src", /favicon\.svg$/);
        // One picture is not a gallery, and a viewer that says "1 / 1" is a viewer with a control on
        // it that never does anything.
        await expect(viewer.getByTestId("image-preview-gallery")).toHaveCount(0);

        await page.keyboard.press("Escape");
        await expect(viewer).toHaveCount(0);
    });

    test("projects a document to text without a browser", async ({ page }) => {
        await signIn(page);
        const title = `Projected ${Date.now()}`;
        await createDocument(page, title);
        await type(page, "# Report\n\nA *projected* sentence.\n");

        const { api, token } = await adminApi();
        try {
            const containerId = await row(page, title).getAttribute("data-container-id");
            expect(containerId, "the sidebar row must expose its container id").toBeTruthy();

            // The server is a full Loro peer (D2), so this answer comes from its own copy of the
            // document — no client rendered it and no client was asked.
            await expect
                .poll(
                    async () => {
                        const response = await api.get(`/api/containers/${containerId}/text`, {
                            headers: { authorization: `Bearer ${token}` }
                        });
                        return response.ok() ? ((await response.json()) as { text: string }).text : "";
                    },
                    { timeout: 20_000 }
                )
                .toContain("A projected sentence.");
        } finally {
            await api.dispose();
        }
    });

    /**
     * Ctrl-Z, and where it leaves the caret.
     *
     * The assertion is the *next character typed*, not a measurement of the cursor: a caret is a
     * position in a document, and the only way to read one out of a browser without asking the
     * editor's own internals is to put something at it. It is also exactly what a person notices —
     * they undo, they carry on typing, and the letters land in the wrong word.
     *
     * The pauses are not padding. Loro merges commits made within a second into one undo step, which
     * is what makes Ctrl-Z take back a burst of typing rather than a letter; without the wait there
     * would be one step where the test needs two.
     */
    test("takes back an edit and carries on typing where it was", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Undo ${Date.now()}`);
        await typeInTheMiddle(page);

        await page.keyboard.press("Control+z");
        await expect(content(page)).toContainText("one two three");
        await expect(content(page)).not.toContainText("and a half");

        await page.keyboard.type("!");
        await expect(content(page)).toContainText("one two! three");
    });

    /** The other direction, which used to put the caret where the *undo* had left it. */
    test("puts it back on redo, with the caret after what returned", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Redo ${Date.now()}`);
        await typeInTheMiddle(page);

        await page.keyboard.press("Control+z");
        await expect(content(page)).not.toContainText("and a half");
        await page.keyboard.press("Control+y");
        await expect(content(page)).toContainText("one two and a half three");

        await page.keyboard.type("!");
        await expect(content(page)).toContainText("one two and a half! three");
    });

    /**
     * **A document scrolls in a `ScrollArea`, and still virtualises** (CLAUDE.md §3).
     *
     * CodeMirror scrolls in `.cm-scroller` by default and draws the platform's bar there. The editor
     * is mounted with `note-outer-scroll` instead, which makes it as tall as its text and hands the
     * scrolling to the component every other surface uses — so the bar in the one place people spend
     * all day is the same bar as everywhere else, rather than a dressed-up native one.
     *
     * The cost of getting that wrong is not visual, which is why this test is not either. If
     * CodeMirror cannot find the scroller above it, it renders **every line of the document**, and a
     * long page becomes slow in a way that no screenshot shows and no unit test can reach. So the
     * assertions are: the outer viewport moved, `.cm-scroller` did not, and the number of lines in
     * the DOM is a small fraction of the number of lines in the document.
     */
    test("scrolls a long document in the shell's own scroller, without giving up virtualisation", async ({ page }) => {
        await signIn(page);
        await createDocument(page, `Scroller ${Date.now()}`);
        await focusEditor(page);

        // `insertText` rather than `type`: 800 lines through the keyboard is a minute of test.
        const total = 800;
        await page.keyboard.insertText(
            Array.from({ length: total }, (_, index) => `Line ${index} lorem ipsum dolor sit amet.`).join("\n")
        );
        await expect(content(page)).toContainText("Line 799");

        const measured = await content(page).evaluate((element) => {
            const viewport = element.closest("[data-slot=scroll-area-viewport]");
            const scroller = element.closest(".cm-scroller");
            return {
                rendered: element.children.length,
                outer: viewport ? { top: viewport.scrollTop, height: viewport.scrollHeight } : null,
                // A scroller that does not scroll: its content is exactly as tall as it is.
                inner: scroller ? scroller.scrollHeight - scroller.clientHeight : null
            };
        });

        // Typing at the end of a long document leaves the caret in view, which is the outer scroller
        // having been scrolled by CodeMirror rather than the inner one.
        expect(measured.outer).not.toBeNull();
        expect(measured.outer!.top).toBeGreaterThan(0);
        expect(measured.inner).toBe(0);
        expect(measured.rendered).toBeLessThan(total / 4);
    });

    /**
     * **Scrolling up past a card leaves the reader going up** (`scroll-anchor.ts`).
     *
     * Virtualisation is what makes the long page above possible and it is also what breaks this one:
     * a card outside the drawn range is not mounted, and one coming back into it is a placeholder for
     * a moment and its real height a moment later. Every one of those changes the height of the page
     * *above the reader*, and the reader goes with it. Reported 2026-08-28, scrolling a page of embeds
     * from the bottom: "I am further up before being reset back a bit again."
     *
     * The measurement is the complaint rather than the mechanism. Numbered lines are read off the top
     * of the pane on every frame while the wheel turns steadily upwards, and going up a document means
     * that number only ever falls; each rise is one throw, and the test names the largest.
     *
     * It has to be a **wheel** and it has to be **continuous**. CodeMirror corrects for this itself
     * when it owns the scroller, when the editor has focus, or within 100ms of a wheel — so a test
     * that clicked first, or that scrolled by assignment and waited a second between steps, passes
     * against the bug. This one reads.
     */
    test("holds the reader's place while scrolling up past a card", async ({ page }) => {
        const stamp = Date.now();
        const lines = (from: number, to: number, word: string): string =>
            Array.from(
                { length: to - from },
                (_, index) => `${word}-${String(from + index).padStart(3, "0")} lorem ipsum.`
            ).join("\n");

        await signIn(page);
        /*
         * A page to embed, rather than a table made on the spot.
         *
         * What the collapse costs is the difference between the card and the one line CodeMirror
         * assumes for what it is not drawing, and what makes it *visible* is the card taking longer
         * than a moment to come back — CodeMirror's own correction covers the first hundred
         * milliseconds after a wheel. A card mounting a container with a document in it takes longer
         * than that; a fresh table, sixteen rows and all, came back inside the window and this test
         * passed against the bug.
         *
         * Short, though. A page taller than the pane virtualises its own text, so its card settles by
         * a couple of hundred pixels the first time anybody reads it — a real shift, once, and not
         * this one.
         */
        await createDocument(page, `Anchoring source ${stamp}`);
        await focusEditor(page);
        await page.keyboard.insertText(lines(0, 12, "INSIDE"));
        await expect(content(page)).toContainText("INSIDE-011");

        await createDocument(page, `Anchoring ${stamp}`);
        await focusEditor(page);
        // A page several panes tall with that card near the top: the arrangement where what is above
        // the reader changes height while they are reading. The numbers are the landmarks.
        await page.keyboard.insertText(lines(0, 120, "MARK"));
        await expect(content(page)).toContainText("MARK-119");
        // The text first and the card dropped in afterwards, from the top of the page: a drop lands
        // where the pointer is, and the pointer is in the middle of whatever is on screen.
        await page.keyboard.press("Control+Home");
        await dragRowIntoDocument(page, `Anchoring source ${stamp}`);
        await expect(shown(page).locator(".cm-note-embed-block").first()).toBeVisible({ timeout: 20_000 });
        await expect(shown(page).locator(".cm-note-embed").first()).toContainText("INSIDE-011", { timeout: 20_000 });

        /*
         * Reloaded before the reading starts, and this is not hygiene.
         *
         * A card that was mounted a moment ago mounts again from the client's own cache, in well
         * under the 100ms CodeMirror's correction covers — so a test that scrolls the page it has
         * just built measures the one case that was never broken. After a reload the container is
         * fetched, which is what a reader who opens a page and scrolls up it is doing.
         */
        await page.reload();
        // Whichever tab the restored layout puts in front, this test is about that document: both of
        // them are open, and the one holding the card is the one to read.
        await page
            .getByTestId("layout-tab")
            .filter({ hasText: `Anchoring ${stamp}` })
            .click();
        await expect(content(page)).toContainText("MARK-000", { timeout: 20_000 });
        await expect(shown(page).locator(".cm-note-embed-block").first()).toBeVisible({ timeout: 20_000 });
        /*
         * And the card has *arrived*, not merely been drawn as the strip it starts as.
         *
         * The space a card keeps while it is scrolled away is the height it was last measured at
         * (`drawnSizes` in `editor/embed-size.ts`), and a reload empties that map. So the height
         * recorded here is whatever the card was when the reader left it: wait only for the block
         * and it is the placeholder, the collapse reserves 30 pixels for a 400-pixel card, and
         * scrolling back up throws the reader twenty-three lines down — the bug's own signature,
         * arriving for a reason no reader could produce. Waiting for the container's text is
         * waiting for the card to be a card. What follows still measures the thing this test is
         * about: the card is destroyed when it leaves the viewport either way.
         */
        await expect(shown(page).locator(".cm-note-embed").first()).toContainText("INSIDE-011", {
            timeout: 20_000
        });

        // Watch the top of the pane from inside the page: a reading per frame, so a throw that is
        // corrected before the next assertion could run is still in the record.
        await content(page).evaluate((element) => {
            const scroller = element.closest("[data-slot=scroll-area-viewport]") as HTMLElement;
            const win = window as unknown as { marks: number[]; scroller: HTMLElement };
            win.scroller = scroller;
            win.marks = [];
            const read = (): void => {
                const top = scroller.getBoundingClientRect().top;
                for (const block of element.children) {
                    if (block.getBoundingClientRect().bottom <= top + 1) {
                        continue;
                    }
                    // Only while the top of the pane is on a line of this page. A card fills the pane
                    // for several screens, and what it is showing there is its own container's
                    // business — an embedded document virtualises its own text, so its height settles
                    // while the reader is inside it and every line of the page below moves up. That
                    // is not the page moving under them: the top of the pane is exactly where they
                    // put it, which is what the frames on either side of the card record.
                    const seen = block.matches(".cm-line") ? /MARK-(\d+)/.exec(block.textContent ?? "") : null;
                    if (seen) {
                        win.marks.push(Number(seen[1]));
                    }
                    break;
                }
                requestAnimationFrame(read);
            };
            read();
        });

        await content(page).evaluate(() => {
            const win = window as unknown as { scroller: HTMLElement };
            win.scroller.scrollTop = win.scroller.scrollHeight;
        });
        await page.waitForTimeout(2000);
        await content(page).evaluate(() => ((window as unknown as { marks: number[] }).marks = []));

        // The pane's own box, not the content's: scrolled to the bottom of a long document, the top
        // of `.cm-content` is a screen and a half above the window and aiming at it aims at nothing.
        const pane = (await shown(page).locator("[data-slot=scroll-area-viewport]").first().boundingBox())!;
        await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2);
        for (let turn = 0; turn < 50; turn += 1) {
            await page.mouse.wheel(0, -120);
            await page.waitForTimeout(60);
        }
        await page.waitForTimeout(1000);

        const marks = await content(page).evaluate(() => (window as unknown as { marks: number[] }).marks);
        const thrown = marks
            .map((mark, index) => (index === 0 ? 0 : mark - marks[index - 1]))
            .filter((step) => step > 0);
        expect(marks.length, "the pane was read while it moved").toBeGreaterThan(30);
        expect(marks[0] - marks[marks.length - 1], "the wheel took the reader a long way up").toBeGreaterThan(20);
        expect(thrown, "the reader was never sent back down the page").toEqual([]);
    });

    /**
     * **The outline column never changes width**, however much of it is open.
     *
     * It expands and collapses under the reader as they scroll — that is the feature — and the column
     * was as wide as its longest *visible* heading, so every branch that opened moved the page's left
     * edge and the text reflowed while it was being read. `min-width: auto` on a flex item is the
     * content-based minimum and the flex basis is clamped up to it; a heading is `white-space: nowrap`,
     * and neither its `overflow: hidden` nor a `min-width: 0` below it reduces what it contributes.
     * With headings long enough — these are — the column took the whole pane and the page was drawn
     * into nothing.
     *
     * Written through the API rather than by typing: what is under test is the geometry of a long,
     * deep outline, and forty headings typed into the editor is four minutes of keystrokes.
     */
    test("keeps the outline column the same width while it opens and closes", async ({ page }) => {
        test.setTimeout(90_000);
        const title = `Outline width ${Date.now()}`;
        const admin = await adminApi();
        try {
            const documentId = await createContainer(admin, await testsRootId(admin), "document", title);
            // Headings far wider than the column, at three levels, with enough text between them that
            // scrolling moves from one to the next. A child's heading is **longer** than its parent's
            // deliberately: a column sized by its contents only changes width when the widest row it
            // is showing changes, so children no longer than their parents would hide the fault.
            const source = ["# Outline width\n\nintro\n"];
            for (let chapter = 1; chapter <= 6; chapter += 1) {
                source.push(
                    `## Chapter ${chapter}, whose heading is already wider than the column is\n`,
                    "body\n".repeat(30)
                );
                for (let part = 1; part <= 3; part += 1) {
                    source.push(
                        `### Part ${chapter}.${part}, whose heading is longer again than the chapter it belongs to\n`,
                        "body\n".repeat(30)
                    );
                }
            }
            await writeMarkdown(admin, documentId, source.join("\n"));

            await signIn(page);
            await openFixtures(page, title);
            (await shownRow(page, title)).click();
            await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });

            const outline = shown(page).locator("[data-slot=outline]").first();
            await expect(outline).toBeVisible({ timeout: 20_000 });
            const scroller = shown(page).locator(".note-outline-main [data-slot=scroll-area-viewport]").first();

            const seen: { rows: number; width: number }[] = [];
            for (let step = 0; step < 30; step += 1) {
                seen.push(
                    await outline.evaluate((nav) => ({
                        rows: nav.querySelectorAll(".note-outline-row").length,
                        width: Math.round(nav.getBoundingClientRect().width)
                    }))
                );
                await scroller.evaluate((element) => element.scrollBy(0, 400));
                await page.waitForTimeout(120);
            }

            // The premise: the outline really did open and close on the way down. Without this the
            // assertion below would pass on an outline that never moved.
            const rows = new Set(seen.map((frame) => frame.rows));
            expect(rows.size, `the outline never expanded (rows: ${[...rows].join(", ")})`).toBeGreaterThan(1);

            // Not merely unchanging — the declared width. A column that has settled on one wrong width
            // is the same fault caught a moment later, when a longer heading than any of these opens.
            const basis = await outline.evaluate((nav) =>
                Math.round(Number.parseFloat(getComputedStyle(nav).flexBasis))
            );
            const widths = new Set(seen.map((frame) => frame.width));
            expect([...widths], "the outline column is not the width it declares").toEqual([basis]);
        } finally {
            await admin.api.dispose();
        }
    });
});

/**
 * Writes a line, waits out the merge window, and then inserts into the middle of it.
 *
 * Two undo steps, the second of them somewhere other than the end of the document — which is the
 * only place a misplaced caret is visible at all.
 */
async function typeInTheMiddle(page: Page): Promise<void> {
    await type(page, "one two three");
    await page.waitForTimeout(1200);
    // Back to just after "two", the way somebody would: to the start of the line, then across.
    await page.keyboard.press("Home");
    for (let step = 0; step < 7; step += 1) {
        await page.keyboard.press("ArrowRight");
    }
    await page.keyboard.type(" and a half");
    await expect(content(page)).toContainText("one two and a half three");
    await page.waitForTimeout(1200);
}
