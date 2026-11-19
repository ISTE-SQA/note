import { expect, test, type Locator, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    resetLayout,
    expandRow,
    revealRow,
    testsRoot,
    testsRootId,
    waitUntilFindable
} from "./fixtures.js";

/**
 * Milestone 1's acceptance criteria in the browser: the tree loads, expanding is lazy, creating and
 * renaming work through the sidebar, and a change made in one tab reaches another tab live.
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

/**
 * A container's own row header. The `treeitem` element wraps its whole subtree, so clicking it would
 * land on some descendant; `[data-slot=container-row]` is the one-line-high header that owns the
 * chevron, the icon and the title.
 */
function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

/** True when a row for this title exists at all. */
function rowCount(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true });
}

/** Opens a row through its chevron and waits for the level below to render. */
async function expand(page: Page, title: string, expectedChild: string): Promise<void> {
    await row(page, title).getByRole("button").first().click();
    await expect(row(page, expectedChild)).toBeVisible();
}

/** Types a name into the inline editor a freshly created row opens with. */
async function nameIt(page: Page, name: string): Promise<void> {
    const editor = page.getByLabel("Container name");
    await expect(editor).toBeFocused();
    await editor.fill(name);
    await editor.press("Enter");
    await expect(row(page, name)).toBeVisible();
}

/**
 * Creates a directory at the *top level*, by right-clicking the level itself.
 *
 * The private root is not a row — the sidebar is its view — and there is no longer a `+` above the
 * rows either: the empty space below them *is* that directory, so it takes the same context menu
 * every other container has. Only the test below uses it, and that test deletes what it makes:
 * everything else the suite creates belongs inside `Tests`.
 */
async function createTopLevelDirectory(page: Page, name: string): Promise<void> {
    const tree = page.getByTestId("container-tree");
    const box = (await tree.boundingBox())!;
    await tree.click({ button: "right", position: { x: 20, y: box.height - 12 } });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
    await nameIt(page, name);
}

/**
 * Presses the mouse on a row and moves it somewhere, leaving the drag *in progress* — the state the
 * test below is about. Playwright's `dragTo` presses and releases in one call, so what the tree was
 * offering before the mouse came up is over by the time an assertion could look at it.
 *
 * Two moves, because the first is what starts the drag and only the ones after it are `dragover`.
 *
 * **The row is scrolled into view first, and the destination is moved with it.** A row that has been
 * pushed below the fold — by nothing more sinister than the fixtures the earlier tests in this file
 * left in `Tests` — still answers `boundingBox()` with the place it *would* be, because the box of a
 * clipped element is a real rectangle and Playwright reports it. Pressing there hits the tree's
 * bottom edge instead of the row, no `dragstart` is raised at all, and the drag that follows is a
 * mouse being moved across a page with nothing attached to it: every assertion about what the tree is
 * offering then fails, for a reason nothing in the failure mentions. It cost this file a test that
 * failed about one run in three, on whichever runs the fixtures happened to reach far enough down.
 *
 * The destination is a point rather than an element, and the caller measured it before this scroll,
 * so it is corrected by the distance scrolled. Both ends of the drag are rows in the same scroller,
 * so that distance is the same for both — and when nothing needed scrolling it is zero, which is why
 * this changes nothing for a drag that was already landing.
 */
async function dragOver(page: Page, title: string, to: { x: number; y: number }): Promise<void> {
    const viewport = page
        .locator("[data-slot=scroll-area-viewport]")
        .filter({ has: page.getByTestId("container-tree") })
        .first();
    const scrolledBy = async (): Promise<number> => viewport.evaluate((node) => node.scrollTop);
    const before = await scrolledBy();
    await row(page, title).scrollIntoViewIfNeeded();
    const shift = (await scrolledBy()) - before;
    const target = { x: to.x, y: to.y - shift };

    const box = (await row(page, title).boundingBox())!;
    // Loud rather than mysterious: if either end is still outside the tree, say so here instead of
    // leaving it to an assertion five lines away that has nothing to do with the reason.
    const frame = (await viewport.boundingBox())!;
    for (const [what, point] of [
        ["the row being dragged", { x: box.x + box.width / 2, y: box.y + box.height / 2 }],
        ["the place it is dragged to", target]
    ] as const) {
        expect(
            point.y >= frame.y && point.y <= frame.y + frame.height,
            `${what} is outside the tree's viewport (${Math.round(point.y)} against ${Math.round(frame.y)}…${Math.round(frame.y + frame.height)}), so the drag cannot start`
        ).toBeTruthy();
    }

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x, target.y, { steps: 6 });
    await page.mouse.move(target.x, target.y, { steps: 2 });
}

/** Creates a directory inside another container, through that row's context menu. */
async function createDirectoryIn(page: Page, parent: string, name: string): Promise<void> {
    await row(page, parent).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
    await nameIt(page, name);
}

test.describe("the container tree", () => {
    /**
     * **A level is listed when it is opened, and not before** (ADR 0135).
     *
     * This assertion has now been turned over twice, which is worth the paragraph, because each
     * version was right about the shell it was written against and silently wrong about the next one.
     *
     * Originally: a level was `GET /api/containers/:id/children`, fetched when its chevron was
     * pressed, and the proof was which ids appeared in the request log. ADR 0135 then moved every
     * container read onto a copy the socket fills, the request stopped being made, and the test
     * passed only when something else on the page happened to ask for a level inside the window it
     * was watching. It was rewritten to assert the opposite — that opening a level costs no request
     * at all.
     *
     * ADR 0135 took the complete copy back out of the shell: a full copy was 11 MB and four seconds on a real
     * account, so the browser loads on demand again — roots and the one level under this account's
     * root when the sidebar mounts, every other level when it is opened, 500 at a time. So the "no
     * request at all" claim became false the day that landed, and this is the claim that replaces it.
     *
     * It is deliberately two-sided. That a level is listed when opened is the cheap half; that a
     * level nobody opened is **not** listed is the half that fails if the shell ever goes back to
     * walking the tree eagerly, which is the cost ADR 0135 exists to avoid.
     */
    test("lists a level when it is opened, and not before", async ({ page }) => {
        const admin = await adminApi();
        // Since Milestone 5 the shell restores the layout it was left in, and a restored container
        // lists whatever its plugin needs. That is a legitimate fetch, and it would make the
        // assertion below depend on the previous test.
        await resetLayout(admin);

        const stamp = Date.now();
        const branch = `Branch ${stamp}`;
        const leaf = `Leaf ${stamp}`;
        const testsId = await testsRootId(admin);
        const branchId = await createContainer(admin, testsId, "directory", branch);
        const leafId = await createContainer(admin, branchId, "directory", leaf);
        await admin.api.dispose();

        // Listings are socket frames, not requests (ADR 0138): each `containerChildren` names its level.
        const listed: string[] = [];
        page.on("websocket", (socket) => {
            socket.on("framesent", (frame) => {
                if (typeof frame.payload !== "string") {
                    return;
                }
                const sent = JSON.parse(frame.payload) as { op?: string; params?: { id?: string } };
                if (sent.op === "containerChildren" && sent.params?.id) {
                    listed.push(sent.params.id);
                }
            });
        });

        await signIn(page);

        // The top level, from the listing the sidebar makes on mount. The private root is not drawn
        // and so can never be opened; its contents are on screen anyway.
        await expect(row(page, testsRoot)).toBeVisible();
        expect(listed, "the branch's own level is not listed before anybody opens it").not.toContain(branchId);

        // One chevron per level, each listing the level under it — once.
        await expand(page, testsRoot, branch);
        await expect.poll(() => listed.filter((id) => id === testsId).length).toBe(1);
        expect(listed, "and still nothing from inside the branch").not.toContain(branchId);

        await expand(page, branch, leaf);
        await expect.poll(() => listed.filter((id) => id === branchId).length).toBe(1);

        // The leaf's chevron was never pressed, so its level is nobody's business: a shell that walks
        // ahead is the 11 MB ADR 0135 removed, and it would read here as one extra id.
        expect(listed, "a level nobody opened is never listed").not.toContain(leafId);
    });

    test("pins a container to the favourites and takes it off again", async ({ page }) => {
        const admin = await adminApi();
        const parent = await testsRootId(admin);
        const title = `Pinned ${Date.now()}`;
        await createContainer(admin, parent, "directory", title);
        await resetLayout(admin);

        await signIn(page);
        await expandRow(page, testsRoot);
        await row(page, title).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Add to favourites" }).click();

        // A section of its own at the top of the sidebar (§6.2), holding a tree row like any other —
        // it expands, and its expansion is the row's own rather than the container's.
        const favourites = page.getByTestId("favourites");
        await expect(favourites.getByRole("treeitem", { name: title, exact: true })).toBeVisible();

        // It is a *setting*, so it is still there in a browser that has just started.
        await page.reload();
        await expect(page.getByTestId("favourites").getByRole("treeitem", { name: title, exact: true })).toBeVisible();

        await page.getByTestId("favourites").getByText(title).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Remove from favourites" }).click();
        // And the section goes with the last row in it: an empty section with a heading is a standing
        // instruction to use a feature, at the top of the one panel a person looks at all day.
        await expect(page.getByTestId("favourites-section")).toHaveCount(0);

        await admin.api.dispose();
    });

    test("creates, renames and deletes a directory from the sidebar", async ({ page }) => {
        await signIn(page);
        const name = `E2E ${Date.now()}`;
        const renamed = `${name} renamed`;

        // The one test that creates at the top level, because it is also the one that clears up
        // after itself: what it makes there it deletes three lines later.
        await createTopLevelDirectory(page, name);

        await row(page, name).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused();
        await editor.fill(renamed);
        await editor.press("Enter");
        await expect(row(page, renamed)).toBeVisible();

        await row(page, renamed).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Delete" }).click();
        await expect(rowCount(page, renamed)).toHaveCount(0);
    });

    /**
     * **`Delete` deletes the row the sidebar has the focus on** — the key every file tree in the
     * world binds, and the one gesture the tree offered only through a right-click.
     *
     * Three cases, and the first two are the ones with a way to go quietly wrong. A **document** row is
     * opened by the click that focuses it, and in a workspace with nothing in it that open *creates* the
     * workspace — whose empty pane mounts a start page for the frame before the tab arrives, and that
     * start page autofocuses its search box out from under the tree. And the **rename box** must keep
     * the key for itself: the chord is registered globally, on the capture-phase listener that gets
     * first refusal on every keystroke in the shell, so a row that counted as focused while its own
     * name was being edited would answer the key meant to take out a character by deleting the
     * container.
     */
    test("deletes the focused row with Delete, from the first click of a session", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const opened = `Opened ${stamp}`;
        const kept = `Keep ${stamp}`;
        const place = `Place ${stamp}`;
        const root = await testsRootId(admin);
        await createContainer(admin, root, "document", opened);
        await createContainer(admin, root, "directory", kept);
        await createContainer(admin, root, "directory", place);
        await admin.api.dispose();

        await signIn(page);
        await expand(page, testsRoot, opened);

        // The first click of the session, on a row a click also opens: nothing is in front of the
        // user yet, so this is the click that makes the workspace.
        await row(page, opened).click();
        await expect(page.getByTestId("start-page")).toBeHidden();
        await page.keyboard.press("Delete");
        await expect(rowCount(page, opened)).toHaveCount(0);

        // The caret is in the name, so the key belongs to the text: it clears the selected title (the
        // box opens with it selected) and the row is still there when the edit is abandoned.
        await row(page, kept).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused();
        await editor.press("Delete");
        await expect(editor).toHaveValue("");
        await editor.press("Escape");
        await expect(row(page, kept)).toBeVisible();

        // A directory: the click does not open a tab at all, it only selects.
        await row(page, place).click();
        await page.keyboard.press("Delete");
        await expect(rowCount(page, place)).toHaveCount(0);
        await expect(row(page, kept)).toBeVisible();
    });

    test("marks a run of rows with Shift, and draws no ring for a mouse's focus", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const names = [`Alfa ${stamp}`, `Bravo ${stamp}`, `Charlie ${stamp}`];
        const root = await testsRootId(admin);
        const made: string[] = [];
        for (const name of names) {
            made.push(await createContainer(admin, root, "document", name));
        }

        await signIn(page);
        await expand(page, testsRoot, names[0]!);

        /**
         * **The ring is the point of this test, not the selection.**
         *
         * A row's focus ring is `--ring`, which is `var(--brand)` — the same blue as the drop
         * indicator. Chrome re-evaluates `:focus-visible` when a **bare modifier** goes down, so a row
         * focused by a click grew that ring the moment Shift was pressed and kept it afterwards, and
         * what it reads as is the sidebar offering a drop nobody asked for. Shift is half of the range
         * gesture, so it happened during the one gesture it was most confusing during.
         *
         * `boxShadow` rather than a class: `ring-1` paints one, and this has to fail if any rule turns
         * a ring back on, not only the rule that did it the first time.
         */
        const ringOf = async (title: string): Promise<string> =>
            row(page, title).evaluate((node) => getComputedStyle(node).boxShadow);

        await row(page, names[0]!).click();
        await expect(row(page, names[0]!)).toBeFocused();
        expect(await ringOf(names[0]!)).toBe("none");

        await page.keyboard.down("Shift");
        expect(await ringOf(names[0]!)).toBe("none");
        await page.keyboard.up("Shift");
        expect(await ringOf(names[0]!)).toBe("none");

        /*
         * The click before the range is not padding. Two bare Shift taps in quick succession are the
         * palette's other shortcut (`Shift Shift`), and the press above was one of them — a mouse
         * press is what tells the key layer that the next Shift belongs to a gesture rather than to a
         * tap, which is the rule `installKeybindings` grew for exactly this. Without it the palette
         * opens over the tree and the range never happens.
         */
        await row(page, names[0]!).click();
        await expect(page.getByTestId("command-palette")).toBeHidden();

        // And the gesture itself: the run from the first row to the third, all three marked.
        await row(page, names[2]!).click({ modifiers: ["Shift"] });
        for (const name of names) {
            await expect(page.getByRole("treeitem", { name, exact: true }).first()).toHaveAttribute(
                "aria-selected",
                "true"
            );
        }
        expect(await ringOf(names[2]!)).toBe("none");

        // Ctrl takes one back out, and opens nothing on the way.
        const tabs = await page.getByTestId("layout-tab").count();
        await row(page, names[1]!).click({ modifiers: ["ControlOrMeta"] });
        await expect(page.getByRole("treeitem", { name: names[1]!, exact: true }).first()).toHaveAttribute(
            "aria-selected",
            "false"
        );
        expect(await page.getByTestId("layout-tab").count()).toBe(tabs);

        // Escape drops the marks. The first row stays selected because the panes are showing it.
        await page.keyboard.press("Escape");
        await expect(page.getByRole("treeitem", { name: names[2]!, exact: true }).first()).toHaveAttribute(
            "aria-selected",
            "false"
        );

        /*
         * **This test takes its rows away again**, which almost nothing else in this file does.
         *
         * `Tests` is emptied at the *start* of a run, so every fixture a test leaves behind is a row
         * the tests after it have to scroll past — and `revealRow`'s sweep is finite. Three rows added
         * this early in the file were enough to put two later fixtures below the fold and fail them,
         * with nothing wrong in either. A test that needs several rows pays for them.
         */
        for (const id of made) {
            await admin.api.delete(`/api/containers/${id}`, { headers: { authorization: `Bearer ${admin.token}` } });
        }
        await admin.api.dispose();
    });

    test("walks the tree with the keyboard, and rings the row rather than the icon", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const box = `Box ${stamp}`;
        const leaf = `Leaf ${stamp}`;
        const after = `After ${stamp}`;
        const root = await testsRootId(admin);
        const boxId = await createContainer(admin, root, "directory", box);
        const made = [boxId, await createContainer(admin, root, "document", after)];
        await createContainer(admin, boxId, "document", leaf);

        await signIn(page);
        await expand(page, testsRoot, box);

        /**
         * The rows say `role="tree"` and `aria-level`, so these are the keys that vocabulary promises.
         * Before this they did nothing at all, and Tab did not even reach a row: the row was
         * unfocusable and the chevron beside it is a real button, so tabbing drew a ring **around the
         * icon**.
         */
        const focused = () => page.locator("[data-slot=container-row]:focus");
        const ringOf = async (locator: Locator): Promise<string> =>
            locator.evaluate((node) => getComputedStyle(node).boxShadow);

        // Clicking a directory also **expands** it, so the level it opens has to have arrived before
        // anything below asks where the focus is: until it does, the line under the folder is a
        // "loading…" placeholder rather than a row.
        await row(page, box).click();
        await expect(row(page, leaf)).toBeVisible();
        await expect(row(page, box)).toBeFocused();

        // Back to shut, from a known state, so the Right/Left pair below tests what it says.
        await page.keyboard.press("ArrowLeft");
        await expect(page.getByRole("treeitem", { name: box, exact: true })).toHaveAttribute("aria-expanded", "false");

        // Out of the tree and back: a walked-to focus rings, and a clicked one does not.
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        await expect(row(page, box)).toBeFocused();
        expect(await ringOf(row(page, box))).not.toBe("none");

        // Right opens the folder; Right again steps into it; Left comes back out and shuts it.
        await page.keyboard.press("ArrowRight");
        await expect(page.getByRole("treeitem", { name: box, exact: true })).toHaveAttribute("aria-expanded", "true");
        // The same wait, and the reason the product refuses to step into a level that has not landed:
        // "the row below" is the placeholder until this is true.
        await expect(row(page, leaf)).toBeVisible();
        await page.keyboard.press("ArrowRight");
        await expect(row(page, leaf)).toBeFocused();
        await page.keyboard.press("ArrowLeft");
        await expect(row(page, box)).toBeFocused();
        await page.keyboard.press("ArrowLeft");
        await expect(page.getByRole("treeitem", { name: box, exact: true })).toHaveAttribute("aria-expanded", "false");

        // Down and up walk the level, and the ring stays on the row the whole way.
        await page.keyboard.press("ArrowDown");
        await expect(row(page, after)).toBeFocused();
        expect(await ringOf(focused())).not.toBe("none");
        await page.keyboard.press("ArrowUp");
        await expect(row(page, box)).toBeFocused();

        // Shift extends the run, the way it does with a click.
        await page.keyboard.press("Shift+ArrowDown");
        for (const name of [box, after]) {
            await expect(page.getByRole("treeitem", { name, exact: true })).toHaveAttribute("aria-selected", "true");
        }

        for (const id of made) {
            await admin.api.delete(`/api/containers/${id}`, { headers: { authorization: `Bearer ${admin.token}` } });
        }
        await admin.api.dispose();
    });

    test("walks the rows with Tab, past the end of the rendered window", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const box = `Tall ${stamp}`;
        const root = await testsRootId(admin);
        const boxId = await createContainer(admin, root, "directory", box);
        // Enough rows that the window renders a slice and the first one is far above it.
        for (let n = 0; n < 40; n += 1) {
            await createContainer(admin, boxId, "document", `Row ${String(n).padStart(2, "0")} ${stamp}`);
        }

        await signIn(page);
        await expand(page, testsRoot, box);
        await expand(page, box, `Row 00 ${stamp}`);

        /**
         * **Tab walks the rows, including the ones that are not mounted.**
         *
         * The window renders a slice, so the row after the last one drawn is not there to tab to and
         * native Tab would leave the sidebar six rows early — `SidebarRows` answers Tab itself for
         * the same reason it answers the arrows.
         *
         * The scroll box is checked too. reka gives it `tabindex="0"` so a keyboard can reach a
         * region it otherwise could not; here it can, and what the stop actually did was take a Tab
         * press and show nothing, immediately before the tree.
         */
        const tree = page.getByTestId("container-tree");
        const viewport = page.locator("[data-slot=scroll-area-viewport]").filter({ has: tree }).first();
        await expect(viewport).toHaveAttribute("tabindex", "-1");

        await row(page, `Row 00 ${stamp}`).focus();
        for (let step = 0; step < 25; step += 1) {
            await page.keyboard.press("Tab");
        }
        // 25 presses from the first row is well past the rendered window, and still on a row.
        const landed = tree.locator("[data-slot=container-row]:focus");
        await expect(landed).toHaveCount(1);
        await expect(landed).toHaveText(new RegExp(`Row 25 ${stamp}`));

        // Shift+Tab is backwards, not "extend the selection".
        await page.keyboard.press("Shift+Tab");
        await expect(tree.locator("[data-slot=container-row]:focus")).toHaveText(new RegExp(`Row 24 ${stamp}`));

        await admin.api.delete(`/api/containers/${boxId}`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        await admin.api.dispose();
    });

    test("expands a structural container instead of opening it", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const place = `Place ${stamp}`;
        const thing = `Thing ${stamp}`;
        const placeId = await createContainer(admin, await testsRootId(admin), "directory", place);
        await createContainer(admin, placeId, "document", thing);
        await admin.api.dispose();

        await signIn(page);
        await expand(page, testsRoot, place);

        // A directory is `structural` in its plugin's manifest, which is a claim about the *gesture*
        // (ADR 0028): the whole row is a chevron. Clicking it shows what is inside and opens nothing.
        await row(page, place).click();
        await expect(row(page, thing)).toBeVisible();
        // Nothing was opened: the group is still the start page it came up on, with no tabs at all.
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);
        await expect(page.getByTestId("start-page")).toBeVisible();

        // And it is a toggle, not a one-way door.
        await row(page, place).click();
        await expect(rowCount(page, thing)).toHaveCount(0);

        // The document inside it is not structural, so the same gesture opens it. This is the half
        // that would still pass if the flag were simply "the sidebar ignores clicks".
        await row(page, place).click();
        await row(page, thing).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
    });

    /**
     * A folder with nothing in it is not a folder that opens.
     *
     * The chevron follows `hasChildren`, so an empty one wears none — and while a click on the row
     * expanded it anyway, the row disagreed with itself: an arrow appeared over a level holding
     * nothing, and vanished again the moment the row was closed. Either the mark or the gesture had to
     * go, and the mark is the honest one: there is nothing behind it.
     */
    test("does not expand a folder with nothing in it", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const empty = `Nothing in here ${stamp}`;
        const later = `Something ${stamp}`;
        const emptyId = await createContainer(admin, await testsRootId(admin), "directory", empty);

        await signIn(page);
        await expand(page, testsRoot, empty);

        const item = page.getByRole("treeitem", { name: empty, exact: true });
        const chevron = row(page, empty).getByRole("button");
        await expect(chevron).toHaveCount(0);

        await row(page, empty).click();
        await expect(item).not.toHaveAttribute("aria-expanded", "true");
        await expect(item.getByRole("group")).toHaveCount(0);
        // Selected, though: the click is not swallowed, it just has nothing to open.
        await expect(item).toHaveAttribute("aria-selected", "true");

        // And it becomes one the moment there is something in it, on the same live change frame that
        // gives any other row its first chevron.
        await createContainer(admin, emptyId, "document", later);
        await admin.api.dispose();
        await expect(chevron).toHaveCount(1);
        await row(page, empty).click();
        await expect(row(page, later)).toBeVisible();
    });

    /**
     * **A double-click must not undo its own first click.**
     *
     * `click` fires twice in a double-click and `dblclick` once, so a folder ran expand, then
     * collapse, then open: the tab appeared and the folder was shut again, having visibly opened on
     * the way. Both halves are asserted, because the tab opening was never the part that broke.
     *
     * The gap between the clicks is deliberate and is the point. Playwright's own `dblclick` sends
     * both within a few milliseconds — faster than the fetch and re-render the first one sets off —
     * so it never meets the state a person meets. `clickCount` is what makes Chromium raise the
     * gesture, which leaves the spacing free.
     */
    test("leaves a folder open when a double click opens it, at human speed", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const place = `Held open ${stamp}`;
        const placeId = await createContainer(admin, await testsRootId(admin), "directory", place);
        await createContainer(admin, placeId, "document", `Inside ${stamp}`);
        await admin.api.dispose();

        await signIn(page);
        await expandRow(page, testsRoot);
        await revealRow(page, place);

        const item = page.getByRole("treeitem", { name: place, exact: true }).first();
        await expect(item).toHaveAttribute("aria-expanded", "false");

        const box = await row(page, place).boundingBox();
        expect(box).not.toBeNull();
        const x = box!.x + Math.min(box!.width - 14, 120);
        const y = box!.y + box!.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down({ clickCount: 1 });
        await page.mouse.up({ clickCount: 1 });
        await page.waitForTimeout(220);
        await page.mouse.down({ clickCount: 2 });
        await page.mouse.up({ clickCount: 2 });

        await expect(page.getByTestId("directory-view").first()).toBeVisible({ timeout: 15_000 });
        // The half that was broken: it opened, and it stayed open.
        await expect(item).toHaveAttribute("aria-expanded", "true");
    });

    /**
     * A place whose **plugin** draws nothing is still a place, and the platform lists it.
     *
     * `probe-shelf` is `structural: true` with no `render` — the shape a wiki category, a calendar's
     * month and a chat server's people all have, none of which the suite can stand up because they
     * need somebody else's server. Double-clicking one used to do nothing at all: the sidebar refused
     * the gesture, and the pane behind the refusal said the contents were in the sidebar.
     *
     * Three things are asserted, and the third is the one that made this worth a fixture type: the
     * pane opens, it holds what is in the shelf, and the search box narrows it to a single row —
     * *server-side*, which is why the row it finds may be one the first page never contained.
     */
    test("opens a place whose plugin has no view, and searches it", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const shelf = `Shelf ${stamp}`;
        const wanted = `Kestrel ${stamp}`;
        const other = `Barometer ${stamp}`;
        const shelfId = await createContainer(admin, await testsRootId(admin), "probe-shelf", shelf);
        await createContainer(admin, shelfId, "document", other);
        await createContainer(admin, shelfId, "document", wanted);
        await admin.api.dispose();

        await signIn(page);
        await expandRow(page, testsRoot);
        await revealRow(page, shelf);

        await row(page, shelf).dblclick();
        const listing = page.getByTestId("container-listing");
        await expect(listing).toBeVisible({ timeout: 15_000 });
        await expect(listing).toContainText(wanted);
        await expect(listing).toContainText(other);

        await listing.locator("[data-slot=list-search-input]").fill("kestrel");
        await expect(listing.locator("[data-container-id]")).toHaveCount(1);
        await expect(listing).toContainText(wanted);
        await expect(listing).not.toContainText(other);
        // The count is above the rows rather than under the field, and it is there for exactly as long
        // as there is something in the box — see `held` in `ContainerList`. It never blanks between
        // keystrokes, which is what stops the list stepping up and down as somebody types.
        await expect(listing.locator("[data-slot=container-list-count]")).toHaveText("1 match");
    });

    /**
     * The other half of ADR 0028: **a place is also a thing you can look at.**
     *
     * `structural` decides what a single click does and nothing else, so the second click opens the
     * folder as a pane — the directory plugin's listing, the same one an embed draws. The two
     * assertions that matter are that the pane exists and that it holds the folder's contents; if the
     * flag were still being read as "no view", the pane would be a sentence saying so.
     */
    test("opens a directory as a pane on a double click", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const place = `Shelf ${stamp}`;
        const inside = `Inside ${stamp}`;
        const placeId = await createContainer(admin, await testsRootId(admin), "directory", place);
        await createContainer(admin, placeId, "document", inside);
        await admin.api.dispose();

        await signIn(page);
        await expand(page, testsRoot, place);

        await row(page, place).dblclick();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        const listing = page.getByTestId("directory-view").first();
        await expect(listing).toBeVisible({ timeout: 15_000 });
        await expect(listing).toContainText(inside);

        // And the row is drawn with the *shell's* glyph for that container, which is the third thing
        // that matters: the plugin cannot resolve an icon name itself, so it asks through
        // `ui.containerIcon` and gets what the sidebar row gets. The listing used to have two shapes
        // of its own — a folder and a page — so every calendar, mail account and drawing in a folder
        // was drawn as a file. Lucide puts the name of the drawing in the svg's class, which is how
        // this can assert *which* icon arrived rather than that some icon did.
        await expect(listing.locator('button[data-container-type="document"] svg')).toHaveClass(/lucide-file-text/);
    });

    /**
     * And that pane takes a drop, because a listing of a place is a place (ADR 0012).
     *
     * The middle of a pane opens what is dropped on it as a tab, which is the right answer over a
     * document and the wrong one over a folder: dragging something onto the folder you are looking at
     * is the obvious way to file it, and it was the one place in the product where that gesture did
     * nothing at all. The rule is the sidebar row's, shared rather than restated
     * (`state/placement.ts`), so both halves of it have to hold here.
     *
     * The chat **channel** is the second half. A directory takes anything, so a move alone would not
     * prove the decision is being made — it is the channel, whose own type says it lives under a
     * group and nowhere else, that has to stay where it is and leave a link behind.
     */
    test("files a container dropped on an open directory, and links one it will not hold", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const shelf = `Filing shelf ${stamp}`;
        const paper = `Filed paper ${stamp}`;
        const chat = `Chat ${stamp}`;
        const roomTitle = `room-${stamp}`;
        const testsId = await testsRootId(admin);
        await createContainer(admin, testsId, "directory", shelf);
        await createContainer(admin, testsId, "document", paper);
        const chatId = await createContainer(admin, testsId, "rocketchat-server", chat);
        const groupId = await createContainer(admin, chatId, "rocketchat-group", "Channels", { group: "channels" });
        await createContainer(admin, groupId, "rocketchat-channel", roomTitle, {
            channelId: `rid-${stamp}`,
            kind: "c"
        });
        await admin.api.dispose();

        await signIn(page);
        await expand(page, testsRoot, shelf);
        await row(page, shelf).dblclick();
        const listing = page.getByTestId("directory-view").first();
        await expect(listing).toBeVisible({ timeout: 15_000 });

        /** The middle of the pane the folder is open in — deliberately not an edge, which splits. */
        const middle = async (): Promise<{ x: number; y: number }> => {
            const box = (await page.getByTestId("layout-pane").first().boundingBox())!;
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        };

        const dropOnPane = async (title: string): Promise<void> => {
            await revealRow(page, title);
            const from = (await row(page, title).boundingBox())!;
            const to = await middle();
            await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
            await page.mouse.down();
            // Two moves: the first starts the drag and dispatches nothing.
            await page.mouse.move(to.x, to.y, { steps: 6 });
            await page.mouse.move(to.x, to.y, { steps: 2 });
            await page.mouse.up();
        };

        await dropOnPane(paper);
        // In the listing, and in the tree under the folder — one row, filed, not a tab opened beside.
        await expect(listing).toContainText(paper, { timeout: 15_000 });
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        const shelfRow = page.getByRole("treeitem", { name: shelf, exact: true });
        await expect(page.getByRole("treeitem", { name: paper, exact: true })).toHaveAttribute(
            "aria-level",
            String(Number(await shelfRow.getAttribute("aria-level")) + 1)
        );

        await expand(page, chat, "Channels");
        await expand(page, "Channels", roomTitle);
        await dropOnPane(roomTitle);
        // A link: the room is still under its group, and the folder has gained a second name for it.
        await expect(listing).toContainText(roomTitle, { timeout: 15_000 });
        await expect(page.getByRole("treeitem", { name: roomTitle, exact: true })).toHaveCount(2);
    });

    /**
     * The container picker, which is one component behind three doors — `ui.pickContainer` from a
     * plugin, the document's `/embed`, and this: where the agent files new chats.
     *
     * It is a quick pick: one field, a list under it, and the place drawn as breadcrumbs *inside* the
     * field. So the assertions are the three things that shape makes possible — a list that is
     * replaced rather than extended, a folder that is *walked into* by clicking it rather than chosen
     * by it, and the folder you are standing in offered as a row of the list rather than as a button
     * in a footer.
     */
    test("walks one level at a time and chooses the folder it is standing in", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const outer = `Outer ${stamp}`;
        const inner = `Inner ${stamp}`;
        const outerId = await createContainer(admin, await testsRootId(admin), "directory", outer);
        await createContainer(admin, outerId, "directory", inner);
        await admin.api.dispose();

        await signIn(page);
        await page.getByTestId("corner-agent").click();
        await page.getByTestId("agent-settings").click();
        await page.getByTestId("chat-folder-choose").click();

        const picker = page.getByRole("dialog");
        await expect(picker).toBeVisible();
        const option = (title: string) => picker.locator("[data-slot=picker-option]").filter({ hasText: title });
        const into = (title: string) =>
            picker.locator("li").filter({ hasText: title }).getByTestId("picker-enter").first();

        // The chevron goes in without choosing. Walking in replaces the list — the fixtures root is
        // gone from it, and what is inside is what is there instead.
        await into(testsRoot).click();
        await expect(option(outer).first()).toBeVisible();
        await expect(option(testsRoot)).toHaveCount(0);

        await into(outer).click();
        await expect(picker.getByTestId("picker-path")).toContainText(outer);
        await expect(option(inner).first()).toBeVisible();

        // Nothing in the list is selected, and the answer is the place itself — the first row.
        await expect(picker.getByTestId("picker-confirm")).toContainText(outer);
        await picker.getByTestId("picker-confirm").click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await page.getByTestId("agent-settings").click();
        await expect(page.getByTestId("chat-folder-name")).toHaveText(outer);
    });

    /**
     * The other way into a folder, and the one that needs no mouse at all: **type the path**. A `/`
     * commits the best match in front of it, exactly as it does in a terminal, and what follows is a
     * search inside the folder that just became the scope.
     */
    test("walks by typing a path, and prefers what is in the folder it is standing in", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const place = `Place ${stamp}`;
        const near = `Report ${stamp}`;
        const far = `Report far ${stamp}`;
        const rootId = await testsRootId(admin);
        const placeId = await createContainer(admin, rootId, "directory", place);
        const nearId = await createContainer(admin, placeId, "directory", near);
        const farId = await createContainer(admin, rootId, "directory", far);
        // **Typing a path is a search**, every segment of it, and indexing is a background job with a
        // debounce in front of it. Nothing here can wait for that on its own: the query goes out once
        // per keystroke, so retrying the expectation re-reads a list the server was never asked to
        // recompute. Raising `indexDelay` to 20s makes this test fail at the second `/` every time,
        // which is how it was found — as one full-suite run in nine, on a loaded machine.
        await waitUntilFindable(admin, place, placeId);
        await waitUntilFindable(admin, near, nearId);
        await waitUntilFindable(admin, far, farId);
        await admin.api.dispose();

        await signIn(page);
        await page.getByTestId("corner-agent").click();
        await page.getByTestId("agent-settings").click();
        await page.getByTestId("chat-folder-choose").click();

        const picker = page.getByRole("dialog");
        const box = picker.getByTestId("picker-input");
        await expect(box).toBeVisible();

        // Two slashes, two levels: the fixtures root, then the folder inside it.
        await box.fill(`${testsRoot}/`);
        await expect(picker.getByTestId("picker-path")).toContainText(testsRoot);
        await box.fill(`${place}/`);
        await expect(picker.getByTestId("picker-path")).toContainText(place);

        // Both containers are called "Report …"; the one in this folder is the one on top.
        await box.fill("Report");
        const first = picker.locator("[data-slot=picker-option]").first();
        await expect(first).toContainText(near);
        await expect(picker.locator("[data-slot=picker-option]").filter({ hasText: far })).toHaveCount(1);

        // And clicking it goes in rather than answering: a folder is chosen from inside it, by the row
        // that names where you are standing.
        await first.click();
        await expect(picker.getByTestId("picker-path")).toContainText(near);
        await picker.getByTestId("picker-confirm").click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await page.getByTestId("agent-settings").click();
        await expect(page.getByTestId("chat-folder-name")).toHaveText(near);
    });

    /**
     * The other half of that split, drawn where a person can see it: **a row that a click opens wears
     * its chevron on its icon.**
     *
     * A document with sections is expandable, but expanding is not what clicking it does. Giving that
     * chevron a column of its own indented the row 20px past every leaf beside it and put the loudest
     * mark on the row at the one control the row is not mainly about. Closed, it is now a badge in the
     * corner of the row's own glyph, and the glyph is the button — so the two gestures are the two
     * halves of the row: the icon expands, the title opens.
     *
     * Both alignments are asserted, because both are the point. Closed, the row lines up with its leaf
     * siblings; open, its chevron stands in the same column a directory's does, which is what makes
     * the badge and the arrow legible as one control rather than two.
     */
    test("expands a document from its icon, and lines it up with its leaf siblings", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const folder = `Badged ${stamp}`;
        const parted = `Parted ${stamp}`;
        const plain = `Plain ${stamp}`;
        const part = `Part ${stamp}`;
        const folderId = await createContainer(admin, await testsRootId(admin), "directory", folder);
        const partedId = await createContainer(admin, folderId, "document", parted);
        // Something inside the document, which is what gives the row a chevron at all.
        await createContainer(admin, partedId, "table", part);
        await createContainer(admin, folderId, "document", plain);
        await admin.api.dispose();

        await signIn(page);
        await expand(page, testsRoot, folder);
        await expand(page, folder, parted);

        const box = async (locator: Locator) => (await locator.boundingBox())!;
        // The row's own glyph: the first svg in it, the chevron being drawn after it.
        const glyph = (title: string) => row(page, title).locator("svg").first();
        const chevron = row(page, parted).getByRole("button").first();

        // Closed, the chevron costs the row no width at all.
        expect(Math.round((await box(glyph(parted))).x)).toBe(Math.round((await box(glyph(plain))).x));

        // And the whole glyph is the target. The badge is drawn at two-thirds — a 10px target in a
        // 32px row is a target that gets missed — so the button keeps its full square over the icon.
        const icon = await box(glyph(parted));
        const hit = await box(chevron);
        expect(Math.round(hit.x)).toBe(Math.round(icon.x));
        expect(Math.round(hit.width)).toBe(Math.round(icon.width));

        // A click in the icon's far corner, as far from the badge as the icon reaches, expands it —
        // and opens nothing, which is the half that separates this from an ordinary row click.
        await page.mouse.click(icon.x + 2, icon.y + 2);
        // Revealed before it is asserted on: the row that has just appeared is the one *after* the
        // document, so in a tree with a run's worth of fixtures above it that is exactly the row the
        // fold falls on — and a row past the fold is not in the DOM at all, the tree being a virtual
        // list. Scrolling changes no `x`, which is what the measurements below are about.
        await revealRow(page, part);
        await expect(row(page, part)).toBeVisible();
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);

        // Open, the chevron has moved into the column, and the glyph has moved over to make room. The
        // poll is the 200ms it takes to travel there.
        await expect.poll(async () => Math.round((await box(glyph(parted))).x - (await box(chevron)).x)).toBe(20);

        // The title still opens the document. Expanding is the icon's gesture, opening is the row's.
        await row(page, parted).locator("span.truncate").click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
    });

    /**
     * Where a drag says it will land, at the two places the answer used to be wrong.
     *
     * Both halves are the same rule: **the drop belongs to whatever the pointer is actually over.**
     * The middle of a row that cannot hold the dragged container used to offer nothing at all, so
     * half of every such row was dead and the only way in was the quarter-height strip at its edge;
     * it now falls back to an insert directly beside that row. And the indented gutter beside a
     * nested child is not a row, so the top level used to claim it — dropping there moved a container
     * from six levels down to the root, which is the one outcome the gesture never meant.
     *
     * The gutter then belonged to the *level*, which was right about the container and wrong about
     * the gesture: it offered "inside this folder", drawn as a ring round the whole indented box, at
     * every point beside a row and in every two-pixel gap between two of them. It is now the row's,
     * and answers with the insert its own edge would.
     */
    test("offers a drop beside a row that cannot hold it, and never at a level the pointer is not on", async ({
        page
    }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const folder = `Folder ${stamp}`;
        const child = `Child ${stamp}`;
        const attachment = `Attachment ${stamp}`;
        const moved = `Moved ${stamp}`;
        const testsId = await testsRootId(admin);
        const folderId = await createContainer(admin, testsId, "directory", folder);
        await createContainer(admin, folderId, "document", child);
        // A file's manifest says `contains: []`, so the middle of its row cannot be a drop *into* it.
        await createContainer(admin, testsId, "file", attachment);
        await createContainer(admin, testsId, "document", moved);
        await admin.api.dispose();

        await signIn(page);
        await expand(page, testsRoot, folder);

        // Dead centre of the file's row: "inside" is impossible, so the offer is the line beside it.
        const target = (await row(page, attachment).boundingBox())!;
        await dragOver(page, moved, { x: target.x + target.width / 2, y: target.y + target.height / 2 });
        await expect(
            page.getByRole("treeitem", { name: attachment, exact: true }).locator("[data-slot=drop-line]").first()
        ).toBeVisible();
        await page.mouse.up();

        // The gutter beside the folder's children — three pixels in, on the rule down its left edge,
        // level with the top of the child's row.
        await expand(page, folder, child);
        // The gutter is the child's own indentation now that the levels are not boxes: three pixels
        // in from the folder's left edge is still the rule down its children's left side, and still
        // has to answer with a line beside the child rather than with the level around it.
        const folderBox = (await row(page, folder).boundingBox())!;
        const nested = (await row(page, child).boundingBox())!;
        await dragOver(page, moved, { x: folderBox.x + 3, y: nested.y + 2 });
        await expect(page.getByTestId("container-tree")).not.toHaveAttribute("data-dropping", "true");
        await expect(
            page.getByRole("treeitem", { name: child, exact: true }).locator("[data-slot=drop-line]").first()
        ).toBeVisible();

        await page.mouse.up();
        // Beside the child, in the folder whose gutter it was — not at the top level, and not inside
        // the child either: the line was drawn above it, not around it. Read from the levels the rows
        // publish, since a flat list has no nesting to ask about.
        const level = async (name: string): Promise<number> =>
            Number(await page.getByRole("treeitem", { name, exact: true }).first().getAttribute("aria-level"));
        // Polled rather than read once: the row is already on screen at the level it came from, so a
        // single read races the move it is meant to be checking.
        await expect.poll(async () => level(moved)).toBe(await level(child));
        expect(await level(moved)).toBe((await level(folder)) + 1);
    });

    /**
     * And nothing at all before it knows the rules.
     *
     * Both halves of the containment rule read the container-type registry, so an empty registry
     * turns every question into "unknown on both ends" and therefore into yes. That is one fetch, and
     * it is missing for a moment on every cold start — so the sidebar spent that moment offering a
     * document dropped inside a file, a publication inside another publication, anything anywhere,
     * with the server refusing each one afterwards as a toast. Refusing the *offer* until the listing
     * lands costs nothing: nobody drags in the first hundred milliseconds of a session.
     */
    test("offers no placement while the container-type registry has not landed", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const attachment = `Attachment ${stamp}`;
        const moved = `Moved ${stamp}`;
        const testsId = await testsRootId(admin);
        // A file's manifest says `contains: []`: nothing may ever be put inside one.
        await createContainer(admin, testsId, "file", attachment);
        await createContainer(admin, testsId, "document", moved);
        await admin.api.dispose();

        await page.route("**/api/container-types**", (route) => route.abort());
        await signIn(page);
        await expand(page, testsRoot, attachment);

        const target = (await row(page, attachment).boundingBox())!;
        await dragOver(page, moved, { x: target.x + target.width / 2, y: target.y + target.height / 2 });
        await expect(row(page, attachment)).not.toHaveClass(/ring-brand/);
        await expect(page.locator("[data-slot=drop-line]")).toHaveCount(0);

        await page.mouse.up();
        await expect(
            page.getByRole("treeitem", { name: attachment, exact: true }).getByRole("treeitem", { name: moved })
        ).toHaveCount(0);
    });

    /**
     * The one thing a level still answers for itself: a folder that is open and has nothing in it.
     *
     * Its rows own the space beside them, so what is left of the indented box is the "Empty" line —
     * and that is the whole point of the box taking drops at all, since a folder six levels down with
     * nothing in it has no row of its own to aim at below its header.
     *
     * Reached the only way it can be reached: a level that is *emptied* while it is open. A folder the
     * server says has nothing in it draws no chevron and does not open at all — clicking it selects it
     * and no more — so the last thing in this one is deleted from under the open row instead.
     */
    test("drops into an open, empty level", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const stamp = Date.now();
        const empty = `Empty folder ${stamp}`;
        const filler = `Only child ${stamp}`;
        const moved = `Filed ${stamp}`;
        const testsId = await testsRootId(admin);
        const emptyId = await createContainer(admin, testsId, "directory", empty);
        const fillerId = await createContainer(admin, emptyId, "document", filler);
        await createContainer(admin, testsId, "document", moved);

        await signIn(page);
        await expand(page, testsRoot, empty);
        await expand(page, empty, filler);

        // Emptied under the open row: the level stays open, and what is left of it is the "Empty" line.
        await admin.api.delete(`/api/containers/${fillerId}`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        await admin.api.dispose();
        await expect(rowCount(page, filler)).toHaveCount(0);

        // The tree is a flat list of rows now (`components/sidebar/flatten.ts`), so the level's own
        // space is no longer a box around its children — it is the "Empty" line drawn where they would
        // be, and that line is what takes the drop.
        const line = page.locator("[data-slot=container-placeholder]").filter({ hasText: "Empty" }).first();
        await expect(line).toBeVisible();

        const box = (await line.boundingBox())!;
        await dragOver(page, moved, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
        await expect(line).toHaveAttribute("data-dropping", "true");

        await page.mouse.up();
        // Containment is not DOM nesting any more, so it is read the way the rows now publish it: the
        // moved row is a level deeper than the folder, and directly below it.
        const folderRow = page.getByRole("treeitem", { name: empty, exact: true });
        const movedRow = page.getByRole("treeitem", { name: moved, exact: true });
        await expect(movedRow).toBeVisible();
        await expect(movedRow).toHaveAttribute(
            "aria-level",
            String(Number(await folderRow.getAttribute("aria-level")) + 1)
        );
        await expect(page.locator("[data-slot=container-placeholder]").filter({ hasText: "Empty" })).toHaveCount(0);
    });

    test("shows a change made in one tab in another tab, live", async ({ browser }) => {
        // Something of this run's own inside `Tests`, so that "both tabs have this level" is a fact
        // about the fixture rather than a guess about somebody else's tree.
        const admin = await adminApi();
        const stamp = Date.now();
        const anchor = `Anchor ${stamp}`;
        await createContainer(admin, await testsRootId(admin), "directory", anchor);
        await admin.api.dispose();

        // Two independent browser contexts: two real sessions, two sockets, no shared state.
        const first = await browser.newContext();
        const second = await browser.newContext();
        const pageOne = await first.newPage();
        const pageTwo = await second.newPage();

        try {
            await signIn(pageOne);
            await signIn(pageTwo);

            // Both tabs must actually have the level open: the sidebar only reconciles changes for
            // parents whose children it has loaded, which is the point of lazy loading.
            for (const page of [pageOne, pageTwo]) {
                await expand(page, testsRoot, anchor);
            }

            const name = `Live ${stamp}`;
            await createDirectoryIn(pageOne, testsRoot, name);

            // No reload, no polling: the `containerChanged` frame has to carry it across.
            await expect(row(pageTwo, name)).toBeVisible({ timeout: 10_000 });

            await row(pageOne, name).click({ button: "right" });
            await pageOne.getByRole("menuitem", { name: "Delete" }).click();
            await expect(rowCount(pageTwo, name)).toHaveCount(0, { timeout: 10_000 });
        } finally {
            await first.close();
            await second.close();
        }
    });
});
