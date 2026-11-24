import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminName,
    adminPassword,
    createContainer,
    expandRow,
    notifyingWorkflow,
    revealRow,
    resetLayout,
    runWorkflow,
    setUpstreamSearch,
    waitUntilFindable,
    testsRoot,
    testsRootId,
    type Admin,
    resetWorkspaces
} from "./fixtures.js";

/**
 * Milestone 5's acceptance criteria, whole: *layouts survive a reload, a plugin's editor never
 * swallows a global shortcut, and a notification emitted by a plugin service reaches the UI in under a
 * second.*
 *
 * Each of those is a claim about a seam that only exists in a real browser:
 *
 * - the layout is server-side state, so "survives a reload" means it came back over HTTP rather than
 *   out of this tab's memory;
 * - the shortcut has to cross a **shadow root** containing a CodeMirror instance that binds Ctrl-K
 *   itself, which is exactly what capture-phase interception is for;
 * - and the notification travels a plugin service token → the ACL → Postgres → the `notify` channel →
 *   a badge, with a stopwatch on it.
 */

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

function row(page: Page, title: string) {
    return item(page, title).locator("[data-slot=container-row]").first();
}

/** The row *and* its subtree — where a tree item's own aria state lives. */
function item(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).first();
}

function tab(page: Page, title: string) {
    return page.getByTestId("layout-tab").filter({ hasText: title });
}

/**
 * An appointment's own row in the palette, out of the rows its name appears in.
 *
 * **Two of them are honest.** A calendar's text projection *is* its entries (ADR 0036,
 * `packages/plugins/calendar/service/main.ts`) — that is what makes "what is on my calendar next
 * week" answerable — and one projection door feeds both the agent and the index, so the nonsense word
 * a fixture invents is in two containers' index rows: the event, and the calendar holding it. Neither
 * is wrong and the count is not stable either way, since the calendar's row is rewritten by the
 * sweep rather than by the write that created the entry.
 *
 * So these tests name the row they are about instead of counting: the one with a **date block** on
 * it, which is the row the calendar plugin draws (`renderHit` is declared on the event, ADR 0059) and
 * the shell's own row for the calendar never has.
 */
function entryHit(page: Page, entry: string) {
    return page
        .getByTestId("search-hit")
        .filter({ hasText: entry })
        .filter({ has: page.getByTestId("calendar-hit-when") });
}

/** Creates a container inside the suite's fixture directory, which is faster than the menu. */
async function seed(type: string, title: string): Promise<{ id: string }> {
    return { id: await createContainer(admin, fixtureParent, type, title) };
}

/**
 * What is actually filed in the fixture directory, over the API.
 *
 * The oracle for anything about *where a container is*, because the sidebar cannot be one: it is a
 * virtual list, so a row's absence from the DOM says where the tree is scrolled and nothing about the
 * tree itself.
 */
async function fixtureChildren(): Promise<{ title: string; type: string; linkTo: string | null }[]> {
    const listed = await admin.api.get(`/api/containers/${fixtureParent}/children?limit=200`, {
        headers: { authorization: `Bearer ${admin.token}` }
    });
    return ((await listed.json()) as { items: { title: string; type: string; linkTo: string | null }[] }).items;
}

/**
 * The same, with a `config` and anywhere in the tree.
 *
 * `createContainer` deliberately does not take one — nearly every fixture is a title and a type. A
 * mirrored container is the exception: a chat room *is* its config, and a message with no `at` and no
 * `messageId` is not a message the view will draw.
 */
async function seedWithConfig(
    type: string,
    parentId: string,
    title: string,
    config: Record<string, unknown>
): Promise<string> {
    const created = await admin.api.post("/api/containers", {
        headers: { authorization: `Bearer ${admin.token}` },
        data: { type, parentId, title, config }
    });
    expect(created.status(), `creating a ${type} returned ${created.status()}`).toBe(201);
    return ((await created.json()) as { id: string }).id;
}

/** A container's body, which for a chat message is what it says. */
async function writeContent(containerId: string, text: string): Promise<void> {
    const written = await admin.api.put(`/api/containers/${containerId}/content`, {
        headers: { authorization: `Bearer ${admin.token}` },
        data: { text, mode: "replace" }
    });
    expect(written.ok(), `writing content returned ${written.status()}`).toBeTruthy();
}

/**
 * Opens the fixture directory and waits for one of this test's containers to appear in it.
 *
 * Everything the suite makes lives in `Tests` rather than at the top level, so the row a test wants
 * to click is one chevron down — and the sidebar fetches that level only when it is opened.
 */
async function openFixtures(page: Page, expected: string): Promise<void> {
    // The fixture directory's own row can be scrolled out of the virtual window by whatever the last
    // test left on screen, and a row that is not in the DOM has no chevron to click.
    await revealRow(page, testsRoot);
    await row(page, testsRoot).getByRole("button").first().click();
    await revealRow(page, expected);
    await expect(row(page, expected)).toBeVisible();
}

/**
 * One API context for the whole file. Signing in is not free — it is argon2id on the server and a row
 * in `session` — and the point of these tests is the shell, not the login form.
 */
let admin: Admin & { userId: string };
let fixtureParent: string;
/** What this instance permitted before the file turned upstream search on — see `setUpstreamSearch`. */
let upstreamWas = false;

test.beforeAll(async () => {
    const context = await adminApi();
    const me = await context.api.get("/api/auth/me", { headers: { authorization: `Bearer ${context.token}` } });
    admin = { ...context, userId: ((await me.json()) as { id: string }).id };
    fixtureParent = await testsRootId(admin);
    /**
     * Asking a mirror what it has not fetched is off on an instance nobody has configured (ADR 0062),
     * and this file has two tests about it. Turned on here and put back below, because it is instance
     * state rather than this worker's — see the helper.
     */
    upstreamWas = await setUpstreamSearch(admin, true);
});

test.afterAll(async () => {
    await setUpstreamSearch(admin, upstreamWas);
    await admin.api.dispose();
});

test.describe("the shell", () => {
    test("keeps a layout across a reload, in a second pane", async ({ page }) => {
        await resetLayout(admin);
        const first = `Layout A ${Date.now()}`;
        const second = `Layout B ${Date.now()}`;
        await seed("document", first);
        await seed("document", second);

        await signIn(page);
        await openFixtures(page, first);

        // A single click is a *preview* tab (§6.3): italic, and replaced by the next preview rather
        // than accumulating. So opening the second one this way must leave exactly one tab behind.
        await row(page, first).click();
        await expect(tab(page, first)).toHaveAttribute("data-preview", "true");
        await row(page, second).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);

        // Double-clicking the tab promotes it, which is what makes room for a second one. A promoted
        // tab drops the attribute entirely rather than setting it to "false" — that is how the strip
        // renders the flag, and it is what the italics key off.
        await tab(page, second).dblclick();
        await expect(tab(page, second)).not.toHaveAttribute("data-preview");
        await row(page, first).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);

        // The layout is written on a debounce, so give the PATCH a moment to land before reloading —
        // there is no user-visible signal for it, and inventing one would be a worse test.
        await page.waitForTimeout(1200);
        await page.reload();

        await expect(page.getByTestId("layout-tab")).toHaveCount(2, { timeout: 15_000 });
        await expect(tab(page, first)).toBeVisible();
        await expect(tab(page, second)).toBeVisible();
        // And the URL names what is in front of you, which is the other half of "survives a reload".
        await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
    });

    test("keeps a tab's instance alive while another tab is in front of it", async ({ page }) => {
        await resetLayout(admin);
        const first = `Alive A ${Date.now()}`;
        const second = `Alive B ${Date.now()}`;
        await seed("document", first);
        await seed("document", second);

        await signIn(page);
        await openFixtures(page, first);
        await row(page, first).click();

        const editor = page.locator("[data-slot=note-editor] .cm-content");
        await expect(editor).toBeVisible({ timeout: 20_000 });
        await editor.click();
        await page.keyboard.type("still here");

        // Marked on the live DOM node. If switching tabs tore the instance down and built it again,
        // the CRDT would faithfully restore the *text* — so text alone proves nothing. A property put
        // on the element by hand survives only if that exact element does.
        await editor.evaluate((element) => element.setAttribute("data-liveness-probe", "1"));

        await tab(page, first).dblclick();
        await row(page, second).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        // Scoped to the instance that is in front: the other one is still in the DOM, which is the
        // point, so an unscoped `.first()` would find the hidden editor and call it a failure.
        await expect(
            page.locator("[data-testid=layout-instance][data-visible] [data-slot=note-editor] .cm-content")
        ).toBeVisible();

        // Both instances are mounted; exactly one is in front. That is the whole mechanism.
        await expect(page.getByTestId("layout-instance")).toHaveCount(2);
        await expect(page.locator("[data-testid=layout-instance][data-visible]")).toHaveCount(1);

        await tab(page, first).click();
        await expect(page.locator("[data-liveness-probe='1']")).toBeVisible();
        await expect(page.locator("[data-liveness-probe='1']")).toContainText("still here");
    });

    /**
     * **The sidebar follows the panes** (`components/sidebar/auto-reveal.ts`).
     *
     * The folder is collapsed on purpose before the tab is switched to, because the interesting half
     * of this is not the highlight — it is that the row the highlight belongs to does not exist yet
     * when the tab comes forward, and the tree has to open its way back down to it.
     */
    test("selects and reveals what the tab in front is showing", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const top = `Reveal top ${stamp}`;
        const folder = `Reveal folder ${stamp}`;
        const buried = `Reveal buried ${stamp}`;
        await seed("document", top);
        const folderId = await createContainer(admin, fixtureParent, "directory", folder);
        await createContainer(admin, folderId, "document", buried);

        await signIn(page);
        await openFixtures(page, top);

        // Two permanent tabs — a preview tab would be replaced by the next open rather than joining it.
        await row(page, folder).getByRole("button").first().click();
        await row(page, buried).dblclick();
        await row(page, top).dblclick();
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await expect(item(page, top)).toHaveAttribute("aria-selected", "true");

        // Out of sight: the row is gone from the tree entirely, and so is the level it was on.
        await row(page, folder).getByRole("button").first().click();
        await expect(row(page, buried)).toBeHidden();

        await tab(page, buried).click();
        await expect(item(page, folder)).toHaveAttribute("aria-expanded", "true");
        await expect(item(page, buried)).toHaveAttribute("aria-selected", "true");
        await expect(row(page, buried)).toBeInViewport();
        await expect(item(page, top)).toHaveAttribute("aria-selected", "false");

        // And back, which is the everyday case: a row that is already on screen only changes colour.
        await tab(page, top).click();
        await expect(item(page, top)).toHaveAttribute("aria-selected", "true");
    });

    /**
     * **A reveal nobody used is folded by the next one** (`openedByReveal` in `auto-reveal.ts`).
     *
     * Opening one mail unfolds an account, a mailbox and thousands of messages; switching away used to
     * leave all of it standing. The folder here is shut, a tab switch opens it, and the next switch
     * shuts it again — unless the tree was touched in between, which is the user saying they are using
     * what they were shown.
     */
    test("folds what a reveal opened when the user moves on without touching it", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const top = `Fold top ${stamp}`;
        const folder = `Fold folder ${stamp}`;
        const buried = `Fold buried ${stamp}`;
        await seed("document", top);
        const folderId = await createContainer(admin, fixtureParent, "directory", folder);
        await createContainer(admin, folderId, "document", buried);

        await signIn(page);
        await openFixtures(page, top);

        await row(page, folder).getByRole("button").first().click();
        await row(page, buried).dblclick();
        await row(page, top).dblclick();
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await row(page, folder).getByRole("button").first().click();
        await expect(item(page, folder)).toHaveAttribute("aria-expanded", "false");

        // Revealed, then left alone: the next tab takes it back.
        await tab(page, buried).click();
        await expect(item(page, folder)).toHaveAttribute("aria-expanded", "true");
        await tab(page, top).click();
        await expect(item(page, top)).toHaveAttribute("aria-selected", "true");
        await expect(item(page, folder)).toHaveAttribute("aria-expanded", "false");

        // Revealed, then used: a click in the tree keeps it open past the next switch.
        await tab(page, buried).click();
        await expect(item(page, folder)).toHaveAttribute("aria-expanded", "true");
        await row(page, buried).click();
        await tab(page, top).click();
        await expect(item(page, top)).toHaveAttribute("aria-selected", "true");
        await expect(item(page, folder)).toHaveAttribute("aria-expanded", "true");
    });

    /**
     * **Opening a filter pill puts the caret in its field** (`data-autofocus`, `FilterBadge`), and the
     * type list is searched rather than scrolled. The Inside picker used to open with focus on its first
     * path crumb, a button, so typing straight after the click went nowhere.
     */
    test("filter pills take the caret, and the type list narrows as you type", async ({ page }) => {
        await resetLayout(admin);
        const top = `Pill top ${Date.now()}`;
        await seed("document", top);
        await signIn(page);
        await openFixtures(page, top);
        // A tab first: an empty workspace has no tab strip, and so no new-tab button.
        await row(page, top).dblclick();
        await expect(item(page, top)).toHaveAttribute("aria-selected", "true");

        await page.getByTestId("layout-tab-new").click();
        const filters = page.getByTestId("start-page").getByTestId("search-filters");

        await filters.getByTestId("filter-type").click();
        const typeBox = page.getByTestId("search-type-input");
        await expect(typeBox).toBeFocused();
        await page.keyboard.type("excali");
        await expect(page.getByTestId("search-type-excalidraw")).toBeVisible();
        await expect(page.getByTestId("search-type-document")).toBeHidden();
        await page.keyboard.press("Enter");
        await expect(page.getByTestId("search-type-excalidraw")).toHaveAttribute("aria-pressed", "true");
        await page.keyboard.press("Escape");
        await expect(filters.getByTestId("filter-type")).toHaveAttribute("data-active", "true");

        await filters.getByTestId("filter-inside").click();
        const pickerBox = page.getByTestId("picker-input");
        await expect(pickerBox).toBeFocused();
        await page.keyboard.type("Tests");
        await expect(pickerBox).toHaveValue("Tests");
    });

    /**
     * **The sidebar follows every door, not only the tab strip** (`components/sidebar/auto-reveal.ts`).
     *
     * The test above switches tabs, which is the one way in that never went through `openContainer` —
     * and `openContainer` selects the container before it opens it, which made auto-reveal's "the user
     * got here from the tree, leave the highlight alone" check true for a search hit, a hit in the
     * palette, an embed's caption and a plugin's `ui.open` alike. All of them landed on a tree that had
     * not moved: the folder still shut, the row still absent, nothing highlighted. So this opens from
     * the start page's search, which shares that door with the rest of them.
     *
     * The caret is asserted on the way past for a reason of its own. `Input` is a component and a `ref`
     * on it is not the `<input>`, so the start page's `focus()` threw on arrival — every new tab opened
     * with an error in the console and no caret in the box it exists to offer.
     */
    test("reveals what a search hit opens, and takes the caret on the way in", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const top = `Hit top ${stamp}`;
        const folder = `Hit folder ${stamp}`;
        const buried = `Hit buried ${stamp}`;
        await seed("document", top);
        const folderId = await createContainer(admin, fixtureParent, "directory", folder);
        const buriedId = await createContainer(admin, folderId, "document", buried);
        await waitUntilFindable(admin, buried, buriedId);

        await signIn(page);
        await openFixtures(page, top);
        await row(page, top).dblclick();
        await expect(item(page, top)).toHaveAttribute("aria-selected", "true");

        // Never opened, so the tree has never listed it: the folder is shut and the row is not there.
        await expect(row(page, buried)).toBeHidden();

        await page.getByTestId("layout-tab-new").click();
        const box = page.getByTestId("start-search-input");
        await expect(box).toBeFocused();

        await box.fill(buried);
        const hit = page.getByTestId("search-hit").filter({ hasText: buried }).first();
        await expect(hit).toBeVisible({ timeout: 15_000 });
        await hit.click();

        await expect(item(page, folder)).toHaveAttribute("aria-expanded", "true");
        await expect(item(page, buried)).toHaveAttribute("aria-selected", "true");
        await expect(row(page, buried)).toBeInViewport();
        await expect(item(page, top)).toHaveAttribute("aria-selected", "false");
    });

    /**
     * **View state survives the layout changing shape around it** (`state/view-state.ts`).
     *
     * Splitting a pane rebuilds the components at that position: the layout tree gains a node where a
     * leaf was, so Vue reconstructs the subtree. Nothing about the *view* changed — same tab, same
     * container — but every `ref` inside it went, and with them the half-written prompt. Which is how
     * this was reported: "I create a new pane below and the one above reloads".
     *
     * The probe is what makes this a test of the fix rather than of an accident. It is set on the live
     * element and is gone afterwards, which proves the instance really was rebuilt; the text is there
     * anyway, which is the whole point.
     */
    test("keeps what a view is doing when the layout is rearranged around it", async ({ page }) => {
        await resetLayout(admin);
        const doc = `Split state ${Date.now()}`;
        await seed("document", doc);

        await signIn(page);
        await openFixtures(page, doc);
        // Something open first: the agent takes a column of its own only when there is a pane to open
        // it beside, and this test is about the pane *below* an existing one.
        await row(page, doc).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);

        // The agent is a plugin now (ADR 0052), so its shortcut exists once its bundle has loaded —
        // a second or so after the shell. Its button in the corner is the visible half of the same
        // fact, and waiting for it is waiting for the right thing rather than for a duration.
        await expect(page.getByTestId("corner-agent")).toBeVisible();
        await page.keyboard.press("Alt+a");
        await expect(page.getByTestId("layout-pane")).toHaveCount(2);
        const composer = page.getByTestId("agent-composer").locator(".cm-content");
        await expect(composer).toBeFocused();
        await page.keyboard.type("half a question");
        await expect(composer).toContainText("half a question");
        await composer.evaluate((element) => element.setAttribute("data-liveness-probe", "chat"));

        const chatPane = page.getByTestId("layout-pane").filter({ has: page.getByTestId("chat-draft") });
        const box = (await chatPane.boundingBox())!;
        // The bottom edge of the agent's own column: a new pane below an existing one.
        await row(page, doc).dragTo(chatPane, { targetPosition: { x: box.width / 2, y: box.height - 12 } });
        await expect(page.getByTestId("layout-pane")).toHaveCount(3);

        await expect(page.locator("[data-liveness-probe='chat']")).toHaveCount(0);
        await expect(page.getByTestId("agent-composer").locator(".cm-content")).toContainText("half a question");
    });

    /**
     * One drop, one outcome (§6.3). A document takes a container dropped into its body — as a
     * *reference*, unless shift asks for an embed — so the pane keeps only its border strip for
     * splitting, and a drop that splits must not also leave a badge behind, which is what the count at
     * the end is watching.
     */
    test("opens a container dragged out of the sidebar, and splits on an edge", async ({ page }) => {
        await resetLayout(admin);
        const first = `Dragged A ${Date.now()}`;
        const second = `Dragged B ${Date.now()}`;
        await seed("document", first);
        await seed("document", second);

        await signIn(page);
        await openFixtures(page, first);
        await row(page, first).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);

        // Dropped on the tab strip: a second tab beside the first, where it was dropped.
        await row(page, second).dragTo(page.getByTestId("layout-tab-strip").first());
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await expect(tab(page, second)).toBeVisible();

        // Dropped in the middle of the document: a reference in the text, and no third tab.
        await tab(page, first).click();
        const pane = page.getByTestId("layout-pane").first();
        const editor = page.locator("[data-testid=layout-instance][data-visible] .cm-content");
        await expect(editor).toBeVisible();
        // Well inside the body: the border strip that splits is narrow over a document, and the
        // first line of an empty one is inside it.
        await row(page, second).dragTo(editor, { targetPosition: { x: 300, y: 300 } });
        await expect(page.getByTestId("note-reference")).toHaveCount(1, { timeout: 15_000 });
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);

        // Dropped near an edge: a new pane, which is the only way to make one with a pointer — and
        // still one reference in the document, because the drop went to the pane rather than through
        // it. Counted per pane: the split opens the same document again, so the second view draws the
        // same one badge.
        const box = (await pane.boundingBox())!;
        await row(page, first).dragTo(pane, { targetPosition: { x: box.width - 6, y: box.height / 2 } });
        await expect(page.getByTestId("layout-pane")).toHaveCount(2);
        await expect(pane.getByTestId("note-reference")).toHaveCount(1);
    });

    /**
     * A tab is a drag source like a row is (ADR 0012): the same payload, so the same targets. It can
     * still be carried between panes, and it can now also be filed on the tree as a **link** and
     * dropped into a document as a **reference** (an embed with shift).
     */
    /**
     * The desktop app's window buttons (ADR 0002).
     *
     * There is no title bar, so the platform draws minimise, maximise and close **over** the top right
     * corner of the page — and the pane in that corner has to leave room for them, or the first tab is
     * under the close button. What the platform reports is `navigator.windowControlsOverlay`, which
     * this test provides: the browser it runs in is not frameless, and the drawing is Chromium's job,
     * but the arithmetic and the choice of pane are ours and are what goes wrong.
     */
    test("keeps the window's own buttons clear of the tabs, in the pane under them", async ({ page }) => {
        await resetLayout(admin);
        const first = `Chrome A ${Date.now()}`;
        const second = `Chrome B ${Date.now()}`;
        await seed("document", first);
        await seed("document", second);

        await page.addInitScript(() => {
            // What the desktop app's preload exposes, and what a frameless window reports.
            Object.defineProperty(globalThis, "note", { value: { desktop: true }, configurable: true });
            Object.defineProperty(navigator, "windowControlsOverlay", {
                configurable: true,
                value: {
                    visible: true,
                    getTitlebarAreaRect: () => ({ x: 0, y: 0, width: window.innerWidth - 138, height: 40 }),
                    addEventListener: () => {}
                }
            });
        });

        await signIn(page);
        await openFixtures(page, first);
        await row(page, first).click();

        const single = page.getByTestId("layout-tab-strip").first();
        await expect(single).toHaveAttribute("data-window-controls", "true");
        await expect(single).toHaveCSS("padding-right", "138px");

        // Split it, and the reservation moves: the buttons are over the *right-hand* pane now, and
        // the left one gets its full width back.
        const pane = page.getByTestId("layout-pane").first();
        const box = (await pane.boundingBox())!;
        await row(page, second).dragTo(pane, { targetPosition: { x: box.width - 6, y: box.height / 2 } });
        await expect(page.getByTestId("layout-pane")).toHaveCount(2);

        const strips = page.getByTestId("layout-tab-strip");
        await expect(strips.last()).toHaveAttribute("data-window-controls", "true");
        await expect(strips.last()).toHaveCSS("padding-right", "138px");
        await expect(strips.first()).not.toHaveAttribute("data-window-controls", "true");
        await expect(strips.first()).toHaveCSS("padding-right", "0px");
    });

    test("drags a tab onto the tree as a link, and into a document as a reference", async ({ page }) => {
        await resetLayout(admin);
        const page1 = `Tabbed A ${Date.now()}`;
        const page2 = `Tabbed B ${Date.now()}`;
        await seed("document", page1);
        const page2Id = (await seed("document", page2)).id;

        await signIn(page);
        await openFixtures(page, page1);
        await row(page, page1).click();
        // Dropped on the strip rather than clicked: a click opens a *preview* tab, and the next
        // click would replace it rather than adding to it.
        await row(page, page2).dragTo(page.getByTestId("layout-tab-strip").first());
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);

        // Onto the file tree: a second name for the container, and the tab stays open — filing
        // something is not closing it.
        //
        // `Tests` has to be *revealed* first, and this is not belt-and-braces: `openFixtures` above
        // scrolled the tree down to the fixture it wanted, and since the tree became a flat virtual
        // list (2026-09-01, `ContainerTree.vue`) a row more than `OVERSCAN` lines above the window is
        // **not in the DOM**. So the drop target simply does not resolve, and `dragTo` presses the
        // mouse on the tab and then waits out the test's whole timeout looking for it. It depends on
        // how long the level is, which is why it passed alone and failed once `Tests` had filled up.
        await revealRow(page, testsRoot);
        await tab(page, page2).dragTo(row(page, testsRoot));
        // Checked against the fixture directory's own listing rather than by counting rows, and for
        // the same reason the reveal above exists: the sidebar is a virtual list, so *which* rows are
        // in the DOM depends on where the tree is scrolled — and the two rows named after this
        // document sit at the far end of a level the reveal just scrolled away from. Counting them
        // saw 0 of an expected 2.
        //
        // **By what it points at, not by its name.** A link carries no title of its own — it resolves
        // one from its target (§2.3) — so it is stored with an empty title and only the *tree* knows
        // what to call it. Filtering this listing by name therefore finds the document and never the
        // link, which reads as the drop having done nothing at all. It had done it every time.
        await expect
            .poll(
                async () =>
                    (await fixtureChildren()).some((child) => child.type === "link" && child.linkTo === page2Id),
                { timeout: 15_000 }
            )
            .toBe(true);
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);

        // Into the open document: a reference, not a third tab and not a move of the tab.
        await tab(page, page1).click();
        const editor = page.locator("[data-testid=layout-instance][data-visible] .cm-content");
        await expect(editor).toBeVisible();
        await tab(page, page2).dragTo(editor, { targetPosition: { x: 300, y: 300 } });
        await expect(page.getByTestId("note-reference")).toHaveCount(1, { timeout: 15_000 });
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
    });

    /**
     * **A wheel over the strip runs the tabs along it** (`lib/wheel.ts`).
     *
     * There is nothing above or below a row of tabs, so a vertical wheel over it can only mean the
     * one direction it *can* go. Worth a browser test rather than only a unit one, because what makes
     * it work is where the listener sits and what it can find from there: the whole strip, including
     * the run past the last tab and the `+` outside the scroller, has to reach the viewport that
     * `ScrollArea` owns.
     */
    test("runs the tabs sideways under a vertical wheel", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const titles = [0, 1, 2, 3].map((index) => `Wheel ${stamp} ${index}`);
        for (const title of titles) {
            await seed("document", title);
        }

        await signIn(page);
        // Narrow, so that four tabs are far more than the strip can hold — a tab is capped at 13rem,
        // so the overflow here is several tabs wide however wide the sidebar happens to have been
        // left. Cheaper than opening the dozen it would take at the default width, and the overflow
        // is the whole subject. Not below 768, where the phone's shell takes over and there is no
        // strip at all (ADR 0210).
        await page.setViewportSize({ width: 800, height: 720 });
        await openFixtures(page, titles[0]!);
        // Double-clicked, because a preview tab is replaced by the next one rather than joining it.
        for (const title of titles) {
            await row(page, title).dblclick();
        }
        await expect(page.getByTestId("layout-tab")).toHaveCount(titles.length);

        const strip = page.getByTestId("layout-tab-strip").first();
        const viewport = strip.locator("[data-slot=scroll-area-viewport]").first();
        const scrolled = async () => viewport.evaluate((element) => element.scrollLeft);
        await expect
            .poll(async () => viewport.evaluate((element) => element.scrollWidth - element.clientWidth))
            .toBeGreaterThan(50);
        await expect(tab(page, titles[0]!)).toBeInViewport();
        await expect(tab(page, titles[titles.length - 1]!)).not.toBeInViewport();

        const box = (await strip.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        // A notch first: the strip moves by what the wheel said, rather than jumping to an end.
        await page.mouse.wheel(0, 200);
        await expect.poll(scrolled).toBe(200);

        await page.mouse.wheel(0, 4000);
        // The far end is reachable, the near end has gone under the pane's edge, and the overshoot
        // stopped there rather than wrapping or scrolling the page behind it.
        await expect(tab(page, titles[titles.length - 1]!)).toBeInViewport();
        await expect(tab(page, titles[0]!)).not.toBeInViewport();
        await expect
            .poll(async () =>
                viewport.evaluate((element) => element.scrollWidth - element.clientWidth - element.scrollLeft)
            )
            .toBeLessThan(2);

        // And back, from over the `+`, which sits outside the scroller and is part of the strip all
        // the same.
        const plus = (await page.getByTestId("layout-tab-new").first().boundingBox())!;
        await page.mouse.move(plus.x + plus.width / 2, plus.y + plus.height / 2);
        await page.mouse.wheel(0, -4000);
        await expect.poll(scrolled).toBe(0);
        await expect(tab(page, titles[0]!)).toBeInViewport();
    });

    test("resizes the sidebar by its edge, and collapses it past the threshold", async ({ page }) => {
        await signIn(page);

        const sidebar = page.getByTestId("shell-sidebar");
        const resizer = page.getByTestId("sidebar-resizer");
        const before = (await sidebar.boundingBox())!;

        /** Drags the divider to an absolute x, in the steps a real pointer would take. */
        async function dragTo(x: number): Promise<void> {
            const handle = (await resizer.boundingBox())!;
            await page.mouse.move(handle.x, handle.y + handle.height / 2);
            await page.mouse.down();
            await page.mouse.move(x, handle.y + handle.height / 2, { steps: 12 });
            await page.mouse.up();
        }

        await dragTo(before.x + before.width + 90);
        await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeGreaterThan(before.width + 60);

        // Dragged in past the collapse threshold the sidebar closes rather than becoming a sliver.
        await dragTo(before.x + 40);
        await expect(sidebar).toBeHidden();

        // And the same edge brings it back, which is what stops the gesture from being one-way: the
        // divider is still there when there is no sidebar behind it.
        await dragTo(before.x + 300);
        await expect(sidebar).toBeVisible();
        await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeGreaterThan(before.width);
    });

    test("closing the last tab closes the workspace, and the plus is where the window lands", async ({ page }) => {
        await resetLayout(admin);
        const title = `Only tab ${Date.now()}`;
        await seed("document", title);

        await signIn(page);
        await openFixtures(page, title);
        await row(page, title).click();
        await expect(tab(page, title)).toBeVisible();
        await expect(page.getByTestId("rail-view-group")).toHaveCount(1);

        await tab(page, title).getByTestId("layout-tab-close").click();

        // §6.1: a workspace is the things you have open, so one with nothing in it is nothing. The
        // last tab closing closes it — including the last workspace — and what is left is the
        // new-workspace page, which the rail's `+` stands for and is drawn as current.
        await expect(page.getByTestId("rail-view-group")).toHaveCount(0);
        await expect(page.locator("[data-new-workspace]")).toBeVisible();
        await expect(page.getByTestId("rail-new-view-group")).toHaveAttribute("data-current", "true");
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);

        // And opening something from there is what brings a workspace back into existence.
        await row(page, title).click();
        await expect(tab(page, title)).toBeVisible();
        await expect(page.getByTestId("rail-view-group")).toHaveCount(1);
    });

    /**
     * The three closes every editor has, on the strip's own menu (§6.3).
     *
     * Through the menu rather than through the store, because the interesting part is not the tree
     * operation — `packages/client/test/layout.test.ts` has that — but that a tab is both a context
     * menu trigger and a drag source, which are two claims on the same element and the reason this is
     * asserted in a browser at all.
     */
    test("closes the others and then all of them from a tab's menu", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const titles = [`Menu A ${stamp}`, `Menu B ${stamp}`, `Menu C ${stamp}`];
        for (const title of titles) {
            await seed("document", title);
        }

        await signIn(page);
        await openFixtures(page, titles[0]);
        // Double-click: a single click leaves a *preview* tab, which the next one would replace.
        for (const title of titles) {
            await row(page, title).dblclick();
            await expect(tab(page, title)).toBeVisible();
        }
        await expect(page.getByTestId("layout-tab")).toHaveCount(3);

        await tab(page, titles[1]).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Close others" }).click();

        // The one the menu was opened on is the one left, and it is what the pane is showing.
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        await expect(tab(page, titles[1])).toHaveAttribute("data-active", "true");

        await tab(page, titles[1]).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Close all" }).click();

        // The last tab of the only pane, so §6.1 applies: the workspace goes with it.
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);
        await expect(page.getByTestId("rail-view-group")).toHaveCount(0);
    });

    /**
     * The rail's half of the same idea (§6.1): middle-click closes a workspace, and the menu closes
     * the others in one go.
     *
     * **Without asking**, since 2026-09-20. It used to ask whenever more than one was closing and any
     * of them was unsaved, and the question overstated the loss — a workspace is an arrangement of
     * tabs, the containers in them are untouched, and what was open is a keystroke away in Recents.
     * The assertion is kept the other way round, because a dialog in front of "Close others" is what
     * this used to do and the everyday gesture is the one to protect.
     */
    test("closes a workspace by middle-click, and the rest from the rail's menu", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const titles = [`Rail A ${stamp}`, `Rail B ${stamp}`, `Rail C ${stamp}`, `Rail D ${stamp}`];
        for (const title of titles) {
            await seed("document", title);
        }

        await signIn(page);
        await openFixtures(page, titles[0]);
        // A workspace comes into existence by opening something, so three of them is `+` then a row.
        for (const title of titles) {
            await page.getByTestId("rail-new-view-group").click();
            await row(page, title).click();
            await expect(tab(page, title)).toBeVisible();
        }
        const tiles = page.getByTestId("rail-view-group");
        await expect(tiles).toHaveCount(4);

        await tiles.last().click({ button: "middle" });
        await expect(tiles).toHaveCount(3);

        await tiles.first().click({ button: "right" });
        await page.getByRole("menuitem", { name: "Close others" }).click();

        await expect(tiles).toHaveCount(1);
        await expect(page.getByRole("alertdialog")).toHaveCount(0);

        // Nothing left to be "other". "Close all" now takes one workspace, which is what "Close" two
        // entries up already does, and leaves the new-workspace page.
        await tiles.first().click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Close others" })).toHaveAttribute("data-disabled", "");
        await page.getByRole("menuitem", { name: "Close all" }).click();
        await expect(tiles).toHaveCount(0);
        await expect(page.locator("[data-new-workspace]")).toBeVisible();
    });

    /**
     * A tooltip opens when the user asked for one, and a focus handed back by a closing overlay is not
     * a request (`@note/ui/lib/gesture`).
     *
     * The bug this is written for: the settings dialog gives the focus back to the tile that opened it,
     * reka's tooltip opens on `focus`, and nothing was left that would ever close the label — the
     * pointer is elsewhere, so no `pointerleave` is coming, and the focus stays put, so no `blur` is
     * either. "Settings and account" sat over the sidebar until the next click somewhere else. Both of
     * the product's tooltips are checked, because both open on a focus: the tile's label is reka's, and
     * the bell's is the delegated `data-tip` of ADR 0018.
     */
    test("does not label a tile the focus was handed back to", async ({ page }) => {
        await signIn(page);

        const settings = page.getByTestId("rail-settings");
        const label = page.locator("[data-slot=tooltip-content]");

        // The pointer asking is still answered.
        await settings.hover();
        await expect(label).toContainText("Settings and account");

        // The press is the answer to the question, so the label goes with the dialog it opened.
        await settings.click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await expect(label).toHaveCount(0);

        await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        // The tile has the focus back — that part is right, and is why the label used to reappear.
        await expect(settings).toBeFocused();
        await page.mouse.move(700, 400);
        await expect(label).toHaveCount(0);

        // The same for Escape, which is a key and was therefore read as the keyboard walking here.
        await settings.click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(label).toHaveCount(0);

        // And for the bell, whose label is an attribute rather than a component.
        const bell = page.getByTestId("rail-notifications");
        const tip = page.getByTestId("plugin-tooltip");
        await bell.hover();
        // The count is part of the label when anything is unread — `Notifications (1)`, capped at
        // `9+` (`NotificationBell.vue`). This test is about *whether* a label is shown, and it does
        // not own the account's unread state: any earlier spec that made a notification leaves one,
        // so pinning the bare word made this fail for a reason that has nothing to do with focus.
        await expect(tip).toHaveText(/^Notifications( \((\d|9\+)\))?$/);
        await bell.click();
        await expect(page.getByTestId("notification-centre")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("notification-centre")).toHaveCount(0);
        await expect(bell).toBeFocused();
        await expect(tip).toHaveCount(0);
    });

    /**
     * A settings section is only as wide as the pane, however long a line inside it is.
     *
     * The bug this is written for: the pane is the shrinking half of the dialog's row, and a flex item
     * whose `min-width` is `auto` cannot be narrower than its content — so one trash row naming a
     * container four folders down made the pane 1,609px inside a 1,024px dialog, which clips
     * `overflow-hidden` and takes Restore and Delete with it. Every row still passed its unit test:
     * the markup had `truncate` on it throughout, and truncation is unreachable while the box is free
     * to grow. Hence a real browser and two assertions about geometry rather than about text.
     */
    test("keeps a deep path in the trash inside the settings dialog", async ({ page }) => {
        const auth = { headers: { authorization: `Bearer ${admin.token}` } };
        let parent = fixtureParent;
        for (const folder of ["Engineering handbook", "Platform team", "Weekly sync notes archive"]) {
            parent = await createContainer(admin, parent, "directory", `${folder} ${Date.now()}`);
        }
        const doomed = await createContainer(admin, parent, "document", `Draft ${Date.now()}`);
        expect((await admin.api.delete(`/api/containers/${doomed}`, auth)).ok()).toBeTruthy();

        await signIn(page);
        await page.getByTestId("rail-settings").click();
        const dialog = page.getByRole("dialog");
        await dialog.getByRole("button", { name: "Trash" }).click();
        const row = page.getByTestId(`trash-entry-${doomed}`);
        await expect(row).toBeVisible();

        const pane = await dialog.boundingBox();
        const entry = await row.boundingBox();
        expect(pane).not.toBeNull();
        expect(entry).not.toBeNull();
        // Inside the dialog, with a pixel of tolerance for the border the two boxes share.
        expect(entry!.x + entry!.width).toBeLessThanOrEqual(pane!.x + pane!.width + 1);
        // And the row's two buttons with it — being drawn is not the same as being reachable, and what
        // put them out of reach was the dialog's own `overflow-hidden` rather than the window's edge.
        for (const button of [`trash-restore-${doomed}`, `trash-purge-${doomed}`]) {
            const box = await page.getByTestId(button).boundingBox();
            expect(box).not.toBeNull();
            expect(box!.x + box!.width).toBeLessThanOrEqual(pane!.x + pane!.width + 1);
        }

        // What gives way is the path, never the date: a row is read for when the thing goes.
        await expect(row).toContainText(/deleted (in \d+ days|tomorrow)/);

        await page.getByTestId(`trash-purge-${doomed}`).click();
        await page.getByRole("button", { name: "Delete permanently" }).click();
        await expect(row).toHaveCount(0);
    });

    test("gives a plugin's editor its own keys but never the shell's", async ({ page }) => {
        await resetLayout(admin);
        const title = `Shortcut ${Date.now()}`;
        await seed("document", title);

        await signIn(page);
        await openFixtures(page, title);
        await row(page, title).click();

        // The editor is inside the container instance's shadow root. Typing into it proves the focus
        // really is in CodeMirror — which binds Ctrl-K itself (`deleteToLineEnd`), so this is the
        // exact collision §2.4.4 is about.
        const editor = page.locator("[data-slot=note-editor] .cm-content");
        await expect(editor).toBeVisible({ timeout: 20_000 });
        await editor.click();
        await page.keyboard.type("shortcut probe");
        await expect(editor).toContainText("shortcut probe");

        await page.keyboard.press("Control+k");

        // The shell's palette opens, and the editor's own Ctrl-K did not also run: the line the caret
        // is on still has everything typed into it.
        await expect(page.getByTestId("search-palette-input")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(editor).toContainText("shortcut probe");
    });

    /**
     * **Double-tap Shift opens the palette** (§6.1) — the quickest door to "open something".
     *
     * Worth a browser to assert, because the tap is not a chord and nothing about it is ordinary: it
     * is a *state machine* over bare modifier presses and releases (`lib/keybindings.ts`) that fires
     * on the second release, and it has to survive the shell's capture-phase listener and a plugin's
     * editor holding focus.
     * The unit tests cover the machine over synthetic events; this covers the two things they cannot
     * — that a real `Shift` keydown arrives with `shiftKey` already set and still counts as a bare
     * tap, and that typing a capital letter is not a first tap.
     */
    test("opens the palette on a double-tap of Shift", async ({ page }) => {
        await signIn(page);

        await page.keyboard.press("Shift");
        await page.keyboard.press("Shift");
        const input = page.getByTestId("search-palette-input");
        await expect(input).toBeVisible();

        // It is the palette, whole: typing into it searches, rather than the box being decoration.
        await input.fill("a");
        await expect(page.getByTestId("search-palette-list")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(input).toBeHidden();

        // A held Shift is a chord in progress, not a tap. `Shift+A` then one tap must leave the
        // palette shut — otherwise every capital letter in the app is half of a shortcut.
        await page.keyboard.press("Shift+KeyA");
        await page.keyboard.press("Shift");
        await expect(input).toBeHidden();
    });

    /**
     * **The palette scrolls, and it does not move under the reader** — the two things that were wrong
     * with it, and both of them geometry a unit test cannot see.
     *
     * The scroll half was not a missing scrollbar but a missing *scroller*: `max-h-[70vh]` leaves
     * every height in the chain indefinite, so reka's viewport (`height: 100%`) resolved to its
     * content's height instead. It was then a scroll container exactly as tall as the thing it was
     * meant to scroll — `scrollHeight === clientHeight` — with the overflow clipped away above it, so
     * there was nothing to grab and nothing to grab it with. Asserting `scrollTop` moved is the only
     * honest way to say "it scrolls"; a visible bar would have been drawn by a `.scroll-area-bounded`
     * that did nothing.
     *
     * The other half is that a centred dialog grows in both directions, so the input and every row
     * already on screen slid upwards as answers arrived — while somebody was typing into them.
     */
    test("scrolls its results, and keeps its top edge still while they arrive", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const shared = `Zibblescroll${stamp}`;
        // Twelve rows of ~60px against a viewport of ~555px: comfortably past the ceiling, and far
        // enough past it that a row growing or shrinking cannot turn this into a coin toss.
        const rows = 12;
        const made: string[] = [];
        for (let index = 0; index < rows; index += 1) {
            made.push(await createContainer(admin, fixtureParent, "document", `${shared} ${index}`));
        }
        await waitUntilFindable(admin, shared, made.at(-1)!);

        await signIn(page);

        await page.keyboard.press("Shift");
        await page.keyboard.press("Shift");
        const input = page.getByTestId("search-palette-input");
        await expect(input).toBeVisible();

        const dialog = page.locator("[data-slot=command-palette]");
        // After its own opening animation, not during: `zoom-in-95` scales the box about its centre,
        // so a shorter box measured mid-flight sits several pixels low and the comparison below would
        // be against a number that was never true.
        await dialog.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
        const topWhenEmpty = (await dialog.boundingBox())!.y;

        await input.fill(shared);
        // Enough rows that the box *must* reach its ceiling. Asserted rather than assumed: this used
        // to search for `test` and lean on whatever the account happened to hold, which is a different
        // number depending on which specs have run — so the test passed alone and failed beside
        // `containers.spec.ts`, reporting that the palette does not scroll.
        await expect(page.getByTestId("search-hit")).toHaveCount(rows, { timeout: 15_000 });

        // The box grew downwards only. A pixel of slack for sub-pixel layout, not for a 130px jump.
        await expect
            .poll(async () => Math.abs((await dialog.boundingBox())!.y - topWhenEmpty), {
                message: "the palette moved when its answers arrived"
            })
            .toBeLessThan(2);

        const viewport = dialog.locator("[data-slot=scroll-area-viewport]");
        await expect
            .poll(async () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight), {
                message: "the palette's viewport never overflowed, so there was nothing to scroll"
            })
            .toBeGreaterThan(0);

        await viewport.evaluate((el) => el.scrollBy(0, 400));
        await expect.poll(async () => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

        await page.keyboard.press("Escape");
        await expect(input).toBeHidden();
    });

    /**
     * **Enter opens the top result**, which is the whole of what a quick-open box is for.
     *
     * It did not. `Search everything for “…”` is in the list for every non-empty term, so the moment
     * the first keystroke narrowed the commands to nothing it was briefly the *only* option and the
     * highlight moved there — and every result that arrived 200ms later appeared above a highlight
     * that had no reason to move again. Typing a word and pressing Enter went to the full search page,
     * past twenty results, every time.
     *
     * Asserted through the ranked list rather than by reading an attribute: what matters is not which
     * row is marked, it is which one Enter opens.
     */
    test("opens the first result when a term is typed and Enter is pressed", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const shared = `Zibbleenter${stamp}`;
        const first = await createContainer(admin, fixtureParent, "document", `${shared} one`);
        await waitUntilFindable(admin, shared, first);

        await signIn(page);
        await page.keyboard.press("Shift");
        await page.keyboard.press("Shift");
        const input = page.getByTestId("search-palette-input");
        await expect(input).toBeVisible();
        await input.fill(shared);

        const hits = page.getByTestId("search-hit");
        await expect(hits.first()).toBeVisible({ timeout: 15_000 });
        await page.keyboard.press("Enter");

        // The container, not `/search`: the highlight was on the row rather than on the way out.
        await expect(page).toHaveURL(new RegExp(`/c/${first}`));
        await expect(input).toBeHidden();
    });

    /**
     * **The word being typed matches as a prefix** (`@note/search-sql`), which is what the palette
     * needs to answer anything at all before the last letter. The configuration is `simple` — whole
     * tokens, no stemming — so this is the difference between a box that fills in as you type and one
     * that stays empty until you finish.
     */
    test("answers before the word is finished", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const shared = `Zibbleprefix${stamp}`;
        const doc = await createContainer(admin, fixtureParent, "document", `${shared} one`);
        await waitUntilFindable(admin, shared, doc);

        await signIn(page);
        await page.keyboard.press("Shift");
        await page.keyboard.press("Shift");
        const input = page.getByTestId("search-palette-input");
        await expect(input).toBeVisible();

        // Three letters short of the whole word, and the nonce makes it unambiguous which row it is.
        await input.fill(shared.slice(0, shared.length - 3));
        await expect(page.getByTestId("search-hit").filter({ hasText: `${shared} one` })).toHaveCount(1, {
            timeout: 15_000
        });
        await page.keyboard.press("Escape");
    });

    /**
     * **A typo still finds the thing** (ADR 0066): trigram similarity against the title, and only
     * where the text query answered nothing at all.
     *
     * Worth a browser rather than only a database, because the whole claim is about what the box does
     * for somebody who mistyped — and the pieces it depends on span three of them: the extension in a
     * migration, the index it needs, and a client that shows the second answer as an ordinary result.
     */
    test("finds what was meant when the word is typed wrong", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const title = `Ravenous${stamp}`;
        const doc = await createContainer(admin, fixtureParent, "document", title);
        await waitUntilFindable(admin, title, doc);

        await signIn(page);
        await page.keyboard.press("Shift");
        await page.keyboard.press("Shift");
        const input = page.getByTestId("search-palette-input");
        await expect(input).toBeVisible();

        // One transposition, and nothing in the instance contains that string as text.
        await input.fill(`Ravneous${stamp}`);
        await expect(page.getByTestId("search-hit").filter({ hasText: title })).toHaveCount(1, { timeout: 15_000 });

        /**
         * Nonsense is still nonsense — the threshold is measured, not hopeful.
         *
         * Without the stamp on purpose. Trigram similarity does not know that a run of digits is an
         * id: `Zzzzqqqq1787…` and `Ravenous1787…` share thirteen characters and score well above the
         * threshold on those alone, which would make this assertion about the stamp rather than about
         * the word.
         */
        await input.fill("Zzzzqqqqwwwwvvvv");
        await expect(page.getByTestId("search-hit")).toHaveCount(0, { timeout: 15_000 });
        await page.keyboard.press("Escape");
    });

    test("opens the agent on Alt+A, and puts the cursor in it", async ({ page }) => {
        await signIn(page);

        // The binding is the chat plugin's (ADR 0052) and arrives with its bundle; the corner button
        // is the same arrival, visible.
        await expect(page.getByTestId("corner-agent")).toBeVisible();
        await page.keyboard.press("Alt+a");

        // The shell captures the tap globally (§6.1) and a tab is what answers it (§8.1). Focus is
        // the other half: somebody who reaches for a shortcut wants to type, not to click into a box.
        await expect(page.getByTestId("chat-draft")).toBeVisible({ timeout: 5_000 });
        // The composer is the document editor now (§8.1), so what takes focus is CodeMirror's
        // contenteditable inside the host that carries the test id, not the host itself.
        await expect(page.getByTestId("agent-composer").locator(".cm-content")).toBeFocused();
    });

    test("delivers a workflow's notification to the badge, and mutes that workflow", async ({ page }) => {
        const { api, token } = admin;
        const headers = { authorization: `Bearer ${token}` };
        await resetLayout(admin);

        // A workflow's notify step is the only thing that can notify (ADR 0053), so that is what this
        // drives: a manual trigger into one notify step carrying the emitter's own appearance
        // (ADR 0053) — a name and a palette colour, both resolved in this browser, which is the only
        // place either of them means anything.
        const title = `Workflow notice ${Date.now()}`;
        const workflowTitle = `Notifies ${Date.now()}`;
        const workflowId = await notifyingWorkflow(admin, await testsRootId(admin), workflowTitle, [
            { title, body: "Pushed over the socket", icon: "circle-alert", color: "red" }
        ]);

        await signIn(page);
        await expect(page.getByTestId("rail-notifications")).toBeVisible();
        // **And the socket is up**, which the stopwatch below assumes and nothing else here waits
        // for. A `notify` frame is not queued for a window that is still connecting — it is sent to
        // the sockets that exist — so a notification emitted a moment too early is not late, it is
        // missing, and the badge then waits for a reload the test never does. On a loaded machine
        // the connect is exactly what slips past the emit.
        await expect(page.getByTestId("rail-settings")).toHaveAttribute("aria-label", /— connected$/);

        await runWorkflow(admin, workflowId);

        // Nothing polls and nothing reloads: the badge is painted by a `notify` frame on the socket
        // that is already open. The bound is the run's, not the socket's — a run is queued background
        // work, and the frame follows the step within milliseconds of it finishing.
        await expect(page.getByTestId("rail-unread-badge")).toBeVisible({ timeout: 15_000 });

        await page.getByTestId("rail-notifications").click();
        const notice = page.getByTestId("notification-row").filter({ hasText: title });
        await expect(notice).toBeVisible();
        await expect(notice).toHaveAttribute("data-unread", "true");

        /*
         * What the row is drawn with, and what it no longer says.
         *
         * The glyph is the *asked-for* one rather than the fallback, which is the whole of ADR 0053's
         * client half: a name arrives over the socket and the shell resolves it against a lucide chunk
         * loaded on demand. The colour is asserted as a resolved value and not as a class — a token
         * that failed to resolve still leaves the class on the element.
         */
        const glyph = notice.getByTestId("notification-icon");
        await expect(glyph).toHaveClass(/lucide-circle-alert/);
        const tint = await glyph.evaluate((element) => getComputedStyle(element).color);
        // Any resolved colour function will do, which is the whole assertion: an unresolved token
        // comes back as the literal `var(--note-label-…)` or as nothing. The *set* has to be this wide
        // because the suite runs against the built shell, and the production CSS minifier rewrites
        // `oklch()` to `lab()` — the same colour, in a syntax `vite dev` never emits. Pinning the
        // function name made this a test of which pipeline served the stylesheet.
        expect(tint, "the palette colour resolves to a real value, not to the token name").toMatch(
            /^(oklch|oklab|lab|lch|color|rgb|hsl)/
        );
        expect(tint).not.toBe(await notice.getByTestId("notification-open").evaluate((e) => getComputedStyle(e).color));

        // The mute key used to be the line under every title. It is the settings dialog's business now.
        await expect(notice).not.toContainText("workflow.notify");

        await page.getByTestId("notification-mark-all").click();
        await expect(page.getByTestId("rail-unread-badge")).toHaveCount(0);
        await page.keyboard.press("Escape");

        /*
         * Switching it off, by name, from the settings dialog (ADR 0053) — the switch that used to exist
         * per plugin and match nothing. On means "this workflow may notify me", so a workflow nobody has
         * touched is on. The row is found by the workflow's id rather than by its title: this account
         * keeps its workflows between runs, and several of them are called "Notifies …".
         */
        await page.getByTestId("rail-settings").click();
        await page.getByRole("dialog").getByRole("button", { name: "Notifications", exact: true }).click();
        const row = page.locator(`[data-testid="notification-mute-workflow"][data-workflow="${workflowId}"]`);
        await expect(row).toContainText(workflowTitle);
        const toggle = row.getByRole("switch");
        await expect(toggle).toHaveAttribute("data-state", "checked");
        const saved = page.waitForResponse(
            (response) => response.url().endsWith("/api/notifications/mutes") && response.request().method() === "PUT"
        );
        await toggle.click();
        expect((await saved).status()).toBe(200);
        await expect(toggle).toHaveAttribute("data-state", "unchecked");

        try {
            // Run it again. The run finishes — a mute is not a failure — and nothing new arrives.
            await runWorkflow(admin, workflowId);
            await expect
                .poll(
                    async () => {
                        const response = await api.get(`/api/workflows/${workflowId}/runs`, { headers });
                        const { runs } = (await response.json()) as { runs: { state: string }[] };
                        return runs.map((entry) => entry.state);
                    },
                    { timeout: 15_000 }
                )
                .toEqual(["done", "done"]);
            const listed = await api.get("/api/notifications?limit=100", { headers });
            const { items } = (await listed.json()) as { items: { title: string }[] };
            expect(items.filter((item) => item.title === title)).toHaveLength(1);
        } finally {
            // This account's mutes outlive the run, and a later spec may reuse a workflow id's source
            // no more than it reuses the id — but a mute list that only grows is junk all the same.
            const mutes = await api.get("/api/notifications/mutes", { headers });
            const kept = ((await mutes.json()) as { source: string; kind: string }[]).filter(
                (mute) => mute.source !== `workflow:${workflowId}`
            );
            await api.put("/api/notifications/mutes", { headers, data: { mutes: kept } });
        }
    });

    /**
     * The centre's two list gestures, in one test because they are two halves of one claim: the next
     * page arrives by scrolling to it, and "clear all" empties the whole thing rather than the rows
     * this tab has scrolled to. Both are only true in a browser — the first is an `IntersectionObserver`
     * against the `ScrollArea`'s viewport rather than the window, and the second has to survive a
     * confirmation dialog opened on top of the tray.
     *
     * Runs last in this file: it deletes this account's notifications, which is also how the fixtures
     * the tests above left behind stop accumulating.
     */
    test("pages the centre by scrolling, and clears it in one gesture", async ({ page }) => {
        const { api, token } = admin;
        const headers = { authorization: `Bearer ${token}` };
        await resetLayout(admin);

        // A clean slate first, for the same reason `globalSetup` deletes its fixtures at the start of a
        // run rather than the end: this account keeps its notifications between runs, and the tests
        // above add to them, so a count is only an assertion about paging if the list is known.
        expect((await api.delete("/api/notifications", { headers })).status()).toBe(200);

        // Two pages' worth, and a bit: one workflow with that many notify steps, run once. A notify
        // step is the only thing that can make a notification (ADR 0053), so this is also the cheapest.
        const run = Date.now();
        const total = 45;
        const steps = Array.from({ length: total }, (_, index) => ({
            title: `Paged ${run} #${String(index).padStart(2, "0")}`
        }));
        await runWorkflow(admin, await notifyingWorkflow(admin, await testsRootId(admin), `Pages ${run}`, steps));
        await expect
            .poll(
                async () => {
                    const response = await api.get("/api/notifications?limit=100", { headers });
                    const { items } = (await response.json()) as { items: { title: string }[] };
                    return items.filter((item) => item.title.startsWith(`Paged ${run} `)).length;
                },
                { timeout: 30_000 }
            )
            .toBe(total);

        await signIn(page);
        await page.getByTestId("rail-notifications").click();
        const rows = page.getByTestId("notification-row");
        // The first page and no more: 30 is the store's page size, and the rest is below the fold.
        await expect(rows).toHaveCount(30);
        // There is no button to press. That is the point of the change — the sentinel is what asks.
        await expect(page.getByTestId("notification-load-more")).toHaveCount(0);
        await expect(page.getByTestId("notification-more")).toHaveCount(1);

        // Scrolling the tray's own viewport, not the window: the list is inside a popover.
        const viewport = page.getByTestId("notification-centre").locator("[data-slot=scroll-area-viewport]");
        await viewport.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
        });
        await expect(rows).toHaveCount(total, { timeout: 5000 });
        // Everything is loaded, so the sentinel goes with the cursor it was asking for.
        await expect(page.getByTestId("notification-more")).toHaveCount(0);

        // No confirmation: it deletes read notifications and everything below the fold, and it is a
        // list of receipts for things that have already been delivered.
        // The list empties optimistically, so the reload below must wait for the server's answer: a
        // reload fired while the DELETE is in flight cancels it, and the next list is the old one.
        const cleared = page.waitForResponse(
            (response) => response.url().endsWith("/api/notifications") && response.request().method() === "DELETE"
        );
        await page.getByTestId("notification-clear-all").click();
        expect((await cleared).status()).toBe(200);
        await expect(page.getByRole("alertdialog")).toHaveCount(0);

        await expect(rows).toHaveCount(0);
        await expect(page.getByTestId("notification-empty")).toBeVisible();
        await expect(page.getByTestId("rail-unread-badge")).toHaveCount(0);

        // And it is the server's list that is empty, not this tab's: a reload asks again.
        await page.reload();
        await page.getByTestId("rail-notifications").click();
        await expect(page.getByTestId("notification-empty")).toBeVisible();
    });
    /**
     * `Ctrl+F` (ADR 0059). Two claims that only a browser can settle: the panel's results are the
     * subtree's and not the instance's, and the panel belongs to the **view** rather than to the
     * container or the window — so a second tab opened beside it does not inherit one.
     *
     * The term is nonsense on purpose. A real word would match whatever else the fixture account has
     * accumulated, and the assertion here is a *count*.
     */
    test("finds inside the container it is opened in, and nowhere else", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const folderTitle = `Find scope ${stamp}`;
        // **Its own nonsense word, not a shared one.** These titles land in the platform's index and
        // stay there, so a word two specs both use is a word they compete over: `files.spec.ts` owns
        // `zibblefrump` — it is baked into the bytes of a PDF fixture — and this test used to seed two
        // more documents carrying it on every run. `ts_rank_cd` put the three-occurrence documents
        // above the PDF's single one, and after enough runs the PDF fell off the first page of its
        // own assertion. The scoped searches below do not need the word to be unique; the *index*
        // does.
        const inside = `Zibblescope inside ${stamp}`;
        const outside = `Zibblescope outside ${stamp}`;

        const folder = await createContainer(admin, fixtureParent, "directory", folderTitle);
        const insideId = await createContainer(admin, folder, "document", inside);
        const outsideId = await createContainer(admin, fixtureParent, "document", outside);
        // Indexing is a debounced background job: both have to be findable before a count means anything.
        await waitUntilFindable(admin, "Zibblescope", insideId);
        await waitUntilFindable(admin, "Zibblescope", outsideId);

        await signIn(page);
        await openFixtures(page, folderTitle);
        await row(page, folderTitle).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(live).toHaveCount(1);

        // Capture phase, through the directory's shadow root — the same seam the palette's test covers.
        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await expect(panel).toBeVisible();
        await panel.getByTestId("container-search-input").fill("Zibblescope");

        // One of the two, and it is the one beneath the folder that is open.
        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(1, { timeout: 15_000 });
        await expect(hits.first()).toContainText(inside);
        await expect(panel.getByTestId("container-search-summary")).toHaveText("1 result");

        // Enter opens the hit, and the tab it opens starts without a panel of its own: this is state
        // that belongs to one view, not to the window and not to the container.
        await hits.first().click();
        await expect(tab(page, inside)).toBeVisible();
        await expect(page.locator("[data-testid=layout-instance][data-visible]")).toHaveCount(1);
        await expect(
            page.locator("[data-testid=layout-instance][data-visible]").getByTestId("container-search")
        ).toHaveCount(0);

        // And the panel the folder's tab had is still there, with what was typed into it.
        await tab(page, folderTitle).click();
        const restored = page.locator("[data-testid=layout-instance][data-visible]").getByTestId("container-search");
        await expect(restored).toBeVisible();
        await expect(restored.getByTestId("container-search-input")).toHaveValue("Zibblescope");
    });
    /**
     * Find-in-view (ADR 0059, phase 2). The claim the platform's index cannot make: a document
     * answers `Ctrl+F` with **every occurrence**, and clicking one moves the editor rather than
     * opening a second copy of what is already on screen.
     */
    test("finds every occurrence in a document, and goes to one without opening a tab", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const title = `Find inside ${stamp}`;
        await createContainer(admin, fixtureParent, "document", title);

        await signIn(page);
        await openFixtures(page, title);
        await row(page, title).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        const editor = live.locator("[data-slot=note-editor] .cm-content");
        await expect(editor).toBeVisible({ timeout: 15_000 });

        // Typed rather than seeded: a document's text lives in a CRDT, so the editor is the only
        // writer there is. Three occurrences, which is what makes "every one of them" assertable.
        await editor.locator(".cm-line").first().click();
        // Three occurrences of a word of this test's own — see the note above about `zibblefrump`.
        // This one is the worst offender: three occurrences rank above the PDF's one, so every run
        // of this test pushed `files.spec.ts` further down a page it has to be on.
        await page.keyboard.type("zibblewhirl one\nmiddle\nzibblewhirl two\nmore\nzibblewhirl three\n");

        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await panel.getByTestId("container-search-input").fill("zibblewhirl");

        // The document's own provider answered, not the index — which would have said "this document
        // matched", once, because it holds one row per container.
        await expect(panel).toHaveAttribute("data-source", "plugin", { timeout: 15_000 });
        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(3);
        await expect(panel.getByTestId("container-search-summary")).toHaveText("3 results");

        // And **no row is headed** (ADR 0059). These used to be numbered "Match 1", "Match 2" — a
        // heading whose content is that a list is a list, above the only thing on the row worth
        // reading, in the one container whose name and path the reader can already see. Every one of
        // them is in the document on screen, so the quoted line is the whole row.
        await expect(hits.first()).not.toContainText("Match");
        await expect(hits.first()).toContainText("zibblewhirl");

        const tabsBefore = await page.getByTestId("layout-tab").count();
        await hits.nth(2).click();

        // `reveal` moved the editor rather than opening a second copy of what is already on screen.
        await expect(page.getByTestId("layout-tab")).toHaveCount(tabsBefore);
        await expect(async () => {
            // The selection lives inside the plugin's shadow root, which is where it has to be asked.
            const selected = await page.evaluate(() => {
                const host = document.querySelector("[data-testid=layout-instance][data-visible] [data-plugin]");
                const root = host?.getRootNode() as ShadowRoot | Document | undefined;
                const selection = (root as unknown as { getSelection?(): Selection | null })?.getSelection?.();
                return (selection ?? window.getSelection())?.toString() ?? "";
            });
            expect(selected.toLowerCase()).toBe("zibblewhirl");
        }).toPass({ timeout: 5000 });
    });

    /**
     * A plugin's own row, and the isolation it depends on (ADR 0059).
     *
     * The probe's stylesheet is hostile on purpose — `* { color: rgb(255, 0, 0) !important }` — so a
     * row it draws proves the design in both directions at once: the sheet must reach **its own row**,
     * and must reach **nothing else in the list**. The cheaper arrangement ADR 0059 rejects, one root
     * for the whole panel adopting every contributing plugin's sheets, passes the first and fails the
     * second, and would be discovered in production by somebody's mail turning red.
     */
    test("lets a plugin draw its own hit, in a shadow root that contains its stylesheet", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const folderTitle = `Mixed hits ${stamp}`;
        // One word both titles share, and it has to be a whole word: the index is
        // `websearch_to_tsquery` over the `simple` configuration, which does not match prefixes, so
        // "Zibble" finds neither "Zibbleprobe" nor "Zibbledoc".
        const shared = `Zibbleset${stamp}`;
        const probeTitle = `${shared} probe`;
        const docTitle = `${shared} doc`;

        const folder = await createContainer(admin, fixtureParent, "directory", folderTitle);
        const probeId = await createContainer(admin, folder, "probe", probeTitle);
        const docId = await createContainer(admin, folder, "document", docTitle);
        await waitUntilFindable(admin, shared, probeId);
        await waitUntilFindable(admin, shared, docId);

        await signIn(page);
        await openFixtures(page, folderTitle);
        await row(page, folderTitle).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await panel.getByTestId("container-search-input").fill(shared);

        // Two hits of two different types, in one ranked list, from the platform's index.
        await expect(panel.getByTestId("container-search-hit")).toHaveCount(2, { timeout: 15_000 });
        await expect(panel).toHaveAttribute("data-source", "platform");

        // The probe's hit is drawn by the probe, and its own CSS reached it.
        const probeTitleCell = panel.getByTestId("probe-hit-title");
        await expect(probeTitleCell).toHaveText(probeTitle);
        await expect(probeTitleCell).toHaveCSS("color", "rgb(255, 0, 0)");

        // And went no further: the document's row beside it, and the panel's own summary, are the
        // shell's and keep the shell's colour.
        const shellRow = panel.getByTestId("container-search-hit").filter({ hasText: docTitle });
        await expect(shellRow).not.toHaveCSS("color", "rgb(255, 0, 0)");
        await expect(panel.getByTestId("container-search-summary")).not.toHaveCSS("color", "rgb(255, 0, 0)");

        /**
         * And the **same row in the palette**, which used to get the shell's.
         *
         * A plugin row is handed a `ctx`, and only this panel had one to hand — the mounted instance
         * of the container being searched. The palette searches everything and stands in no
         * container, so it fell back to the shell's row: the same chat message looked like a chat
         * message here and like a document there, printed twice with the speaker left out. A row now
         * gets the plugin's own context where there is no container's (`HitRowContext`).
         */
        await page.keyboard.press("Escape");
        await page.keyboard.press("Control+k");
        await page.getByTestId("search-palette-input").fill(shared);
        const paletteRow = page.getByTestId("search-hit").filter({ hasText: probeTitle });
        await expect(paletteRow.getByTestId("plugin-hit-row")).toHaveAttribute("data-container-type", "probe", {
            timeout: 15_000
        });
        await expect(page.getByTestId("probe-hit-title").last()).toHaveText(probeTitle);
        // The document beside it is still the shell's row: this is per type, not per list.
        await expect(
            page.getByTestId("search-hit").filter({ hasText: docTitle }).getByTestId("plugin-hit-row")
        ).toHaveCount(0);
    });

    /**
     * Capture (ADR 0028): a hit inside a container that claims its subtree opens **that** container,
     * and is then shown inside it.
     *
     * The two types that make this claim in earnest — a RocketChat server and a mail account — both
     * need somebody else's server to exist at all, so the machinery that decides where a hit opens
     * had no browser test. That machinery got three ordering bugs wrong in a row, every one of them
     * invisible to a unit test and obvious in a browser: a reveal that fired before the plugin had
     * mounted, a wait keyed on a tab that did not exist yet, and a view that scrolled itself back to
     * where it started. `probe-nest` is the smallest fixture that makes them assertable.
     *
     * **With nothing open**, which is the case that broke: capture is most useful from the palette,
     * the palette is most useful when the screen is empty, and an empty screen has no active tab for
     * a reveal to be aimed at.
     */
    test("opens the container that captures a hit, and shows the hit inside it", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const nestTitle = `Capture nest ${stamp}`;
        // One whole word both probes share: the index is `websearch_to_tsquery` over the `simple`
        // configuration, which does not match prefixes.
        const shared = `Zibblecapture${stamp}`;
        const inside = `${shared} inside`;
        const loose = `${shared} loose`;

        const nest = await createContainer(admin, fixtureParent, "probe-nest", nestTitle);
        const insideId = await createContainer(admin, nest, "probe", inside);
        const looseId = await createContainer(admin, fixtureParent, "probe", loose);
        await waitUntilFindable(admin, shared, insideId);
        await waitUntilFindable(admin, shared, looseId);

        await signIn(page);
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);

        await page.keyboard.press("Control+k");
        await expect(page.getByTestId("search-palette-input")).toBeVisible();
        await page.getByTestId("search-palette-input").fill(shared);
        const hits = page.getByTestId("search-hit");
        await expect(hits).toHaveCount(2, { timeout: 15_000 });

        // The probe inside the nest. What opens is the **nest**, not the probe — one tab, and it is
        // the container that made the claim.
        await hits.filter({ hasText: inside }).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        await expect(tab(page, nestTitle)).toBeVisible();
        await expect(tab(page, inside)).toHaveCount(0);

        // And the thing that was actually clicked on was not thrown away: the nest was handed it and
        // says so. This is the half that makes capture worth having rather than merely surprising.
        await expect(page.getByTestId("probe-nest-revealed")).toHaveText(inside, { timeout: 15_000 });

        /**
         * The other probe is in the fixture directory, which claims nothing — so it opens as itself.
         * Capture is a claim one container makes about its own subtree, not a rule about a type.
         */
        await page.keyboard.press("Control+k");
        await page.getByTestId("search-palette-input").fill(shared);
        await expect(hits).toHaveCount(2, { timeout: 15_000 });
        await hits.filter({ hasText: loose }).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await expect(tab(page, loose)).toBeVisible();
    });

    /**
     * **Capture is what *opening* means, not what a search hit means** (ADR 0028).
     *
     * The previous test goes through the palette, which is the one door capture ever had. This one
     * goes through the two that mattered and did not: a plugin asking for a container, and the tree.
     *
     * The nest lists its children with two buttons, and the difference between them is invisible to
     * everything except a browser. `open` is `ctx.ui.open(child)`, which is what an embedded event's
     * caption, a reference badge and a notification's action all reduce to — before ADR 0028 it put
     * the probe in a **second tab**, beside the nest that knows how to show it. `open exactly` is the
     * escape hatch, for a plugin that is the application and wants one of its own insides out.
     *
     * And the tree is the gesture capture must not touch: a row **is** the container, pointed at by
     * name in the one place that shows where everything lives.
     */
    test("captures a plugin's open, and leaves the tree pointing at what it names", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const nestTitle = `Opened nest ${stamp}`;
        const childTitle = `Opened probe ${stamp}`;

        const nest = await createContainer(admin, fixtureParent, "probe-nest", nestTitle);
        await createContainer(admin, nest, "probe", childTitle);

        await signIn(page);
        await expandRow(page, testsRoot);
        // `Tests` is long by the time this file gets here and the tree only renders what it shows,
        // so the row has to be scrolled to before it is a thing that can be clicked.
        await revealRow(page, nestTitle);
        await row(page, nestTitle).dblclick();
        await expect(tab(page, nestTitle)).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("probe-nest-revealed")).toHaveText("nothing revealed", { timeout: 15_000 });

        /**
         * **Captured**: one tab, still the nest, and the nest was handed the child.
         *
         * The tab count is the assertion that matters. `ui.open` reached the same door as everything
         * else, the door resolved the application above the probe, and the application was already on
         * screen — so opening resolved to focusing what is in front of the reader.
         */
        await page.getByTestId("probe-nest-open").first().click();
        await expect(page.getByTestId("probe-nest-revealed")).toHaveText(childTitle, { timeout: 15_000 });
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);

        // **Exact**: the same child, the same call, one word different, and now it is a tab.
        await page.getByTestId("probe-nest-open-exact").first().click();
        await expect(tab(page, childTitle)).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);

        /**
         * And the tree, which is `exact` for the same reason it always was: the row is the thing.
         * A double-click on a probe inside a nest opens the **probe** — not the nest with the probe
         * revealed in it — or the sidebar would be telling the reader that a container they can see
         * is somewhere they cannot open.
         *
         * That a tab for the child exists at all is the assertion: under capture there would never be
         * one, whatever else were open. It is in front, which is the other half of "the row opened".
         */
        // Both halves of it: the server's workspaces and this browser's own, which is where the two
        // tabs above actually are — a workspace is local until somebody saves it. See
        // `resetWorkspaces`, which reloads onto the clean slate rather than merely making one.
        await resetWorkspaces(page, admin);
        await expect(page.getByTestId("layout-tab")).toHaveCount(0, { timeout: 15_000 });
        await expandRow(page, testsRoot);
        await expandRow(page, nestTitle);
        await row(page, childTitle).dblclick();
        await expect(tab(page, childTitle)).toBeVisible({ timeout: 15_000 });
        await expect(tab(page, childTitle)).toHaveAttribute("data-active", "true");
    });

    /**
     * **A row says where a hit is, and only as far as the reader cannot already see it** (ADR 0059).
     *
     * The same hit, in two lists, saying two different things — which is the whole claim, and which no
     * screenshot of one list can distinguish from a breadcrumb that happens to be short. `probe-nest`
     * is the fixture because it declares `openCapture`, so a probe inside one is exactly the shape
     * the rule was written for; the two types that make the claim in earnest need somebody else's mail
     * or chat server to exist at all.
     */
    test("says where a hit is in the palette, and stops saying it inside the container", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const nestTitle = `Located nest ${stamp}`;
        const word = `Zibblewhere${stamp}`;
        const probeTitle = `${word} probe`;

        const nest = await createContainer(admin, fixtureParent, "probe-nest", nestTitle);
        const probeId = await createContainer(admin, nest, "probe", probeTitle);
        await waitUntilFindable(admin, word, probeId);

        await signIn(page);

        // Standing nowhere: the row names the container a click would open, which is the nest.
        await page.keyboard.press("Control+k");
        await page.getByTestId("search-palette-input").fill(word);
        await expect(page.getByTestId("probe-hit-title")).toHaveText(probeTitle, { timeout: 15_000 });
        await expect(page.getByTestId("probe-hit-where")).toHaveText(nestTitle);

        // Inside the nest, the same hit says nothing about where it is: the panel is attached to the
        // thing the palette had to name, its title is on the tab, and twenty rows repeating it is the
        // column spent on the one fact the reader is certain of.
        await page.getByTestId("search-hit").first().click();
        await expect(tab(page, nestTitle)).toBeVisible();
        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await panel.getByTestId("container-search-input").fill(word);
        await expect(panel.getByTestId("probe-hit-title")).toHaveText(probeTitle, { timeout: 15_000 });
        await expect(panel.getByTestId("probe-hit-where")).toHaveText("");
    });

    /**
     * A **table** answers with the cell (ADR 0059, phase 6).
     *
     * The claim the index cannot make, one type further on from the document above: a table is forty
     * rows of short strings, and "this table matched" does not say which one. Typed rather than
     * seeded, for the same reason the document's test types — a grid's cells live in a CRDT and the
     * editor is the only writer there is.
     */
    test("finds the cell in a table, and puts the caret in it", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const title = `Grid ${stamp}`;
        // A table is `creatableIn: ["document", ...]` — it is a thing you put in a page — so the
        // fixture is a page with one in it, opened on its own.
        const page_ = await createContainer(admin, fixtureParent, "document", `Page ${stamp}`);
        await createContainer(admin, page_, "table", title);

        await signIn(page);
        await openFixtures(page, `Page ${stamp}`);
        await expandRow(page, `Page ${stamp}`);
        await row(page, title).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        const cell = (rowIndex: number, column: number) =>
            live.locator(`[data-cell="${rowIndex}-${column}"] .cm-content`);
        await expect(cell(0, 0)).toBeVisible({ timeout: 15_000 });

        // A header row and one data row under it, so the hit can be named by its column's heading.
        await cell(0, 1).click();
        await page.keyboard.type("Owner");
        await cell(1, 1).click();
        await page.keyboard.type(`zibbleowner${stamp}`);
        await cell(1, 0).click();

        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await panel.getByTestId("container-search-input").fill(`zibbleowner${stamp}`);

        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(1, { timeout: 15_000 });
        // Named by where it is, out of the table's own header row — not "match 1".
        await expect(hits.first()).toContainText("Owner · row 1");

        await hits.first().click();
        // The caret is *in* the cell with the word selected, and no second tab was opened to do it.
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        await expect(async () => {
            const selected = await page.evaluate(() => {
                // Down through the shadow roots: the cell is an editor inside the plugin's root, and
                // `document.activeElement` stops at the host that contains it. What is selected is a
                // DOM selection inside that root rather than a `<textarea>`'s range (ADR 0072), and
                // a shadow root answers `getSelection` itself where the document cannot see in.
                let root: DocumentOrShadowRoot = document;
                let element: Element | null = document.activeElement;
                while (element?.shadowRoot?.activeElement) {
                    root = element.shadowRoot;
                    element = element.shadowRoot.activeElement;
                }
                const selection = (root as unknown as { getSelection?: () => Selection | null }).getSelection?.();
                return selection?.toString() ?? "";
            });
            expect(selected).toBe(`zibbleowner${stamp}`);
        }).toPass({ timeout: 5000 });
    });

    /**
     * A **calendar** goes to the day (ADR 0059, phase 6), from inside it and from the palette.
     *
     * The type with no provider of its own: its entries are containers, so the index answers what
     * matches better than the plugin could. What it cannot do is the going — an appointment opened in
     * a tab is a date with no week around it — so this asserts the *reveal*, which is the whole of
     * what the calendar contributes, and the `openCapture` that is what lets a hit from anywhere
     * else reach it (ADR 0028).
     *
     * The row is the third claim (ADR 0059): an appointment's whole point is **when** it is, which is
     * a field the index never sees, and the year and month it is filed under are this plugin's own
     * shelving rather than a place anybody would name.
     *
     * Seeded through the API rather than typed, because an event is configuration and not a document
     * (ADR 0021): there is no CRDT here for a UI to be the only writer of.
     */
    test("moves a calendar to the day an entry is on", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const title = `Diary ${stamp}`;
        const entry = `Zibbleretro${stamp}`;
        const calendar = await createContainer(admin, fixtureParent, "calendar", title);
        // Far enough from today that the month the calendar opens on cannot be the month it must move
        // to, whenever this runs.
        const day = new Date(Date.now() + 1000 * 60 * 60 * 24 * 120);
        const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
        const created = await admin.api.post("/api/containers", {
            headers: { authorization: `Bearer ${admin.token}` },
            data: {
                type: "calendar-event",
                parentId: calendar,
                title: entry,
                config: { start: iso, end: iso, allDay: true }
            }
        });
        expect(created.status()).toBe(201);
        await waitUntilFindable(admin, entry, ((await created.json()) as { id: string }).id);

        await signIn(page);
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);

        /**
         * From the palette, with nothing open: the row says which calendar and what day, and the
         * click opens the **calendar** rather than the appointment on its own.
         */
        await page.keyboard.press("Control+k");
        await page.getByTestId("search-palette-input").fill(entry);
        const found = entryHit(page, entry);
        await expect(found).toHaveCount(1, { timeout: 15_000 });
        // The date block, which is the row's answer before anybody reads a word of it. Not the folders
        // between: `2026 / August` is where this plugin files an entry, not where it is.
        await expect(found.getByTestId("calendar-hit-when")).toContainText(String(day.getDate()));
        await expect(found.getByTestId("calendar-hit-where")).toHaveText(title);

        await found.click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        await expect(tab(page, title)).toBeVisible();
        await expect(tab(page, entry)).toHaveCount(0);

        // No second door needed: the palette opened it, which is the point of the assertions above.
        const live = page.locator("[data-testid=layout-instance][data-visible]");
        // The calendar's own furniture — there is no `data-slot` on this view, and the toolbar is
        // what says the grid is up.
        await expect(live.getByRole("button", { name: "Today" })).toBeVisible({ timeout: 15_000 });

        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await panel.getByTestId("container-search-input").fill(entry);
        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(1, { timeout: 15_000 });

        // Inside the calendar the same row stops naming it — the searched container is the one place
        // on the screen the reader is certain of (ADR 0059) — and still says when.
        await expect(hits.getByTestId("calendar-hit-where")).toHaveCount(0);
        await expect(hits.getByTestId("calendar-hit-when")).toContainText(String(day.getDate()));

        await hits.first().click();

        /**
         * The chip is **lit**, as a surface rather than as an outline.
         *
         * Read inside one `evaluate` because the mark is a two-second animation and then it is gone:
         * a locator assertion that misses the window is a flake, and one that catches it by luck is
         * worse. The poll starts in the page the instant the click returns.
         *
         * `inset` is the whole of what is asserted, and it is the whole of the fix. The mark used to
         * be a two-pixel ring, which on a filled block — an appointment with a duration is one — is
         * invisible at the size a chip is drawn. An inset shadow flooded over the box is a wash over
         * whatever colour the chip already has, and it is the one word that cannot survive a revert
         * to `box-shadow: 0 0 0 2px`.
         */
        const lit = await live
            .locator("[data-entry]")
            .first()
            .evaluate(async (element) => {
                const surface = element.closest(".calendar-surface") ?? element.getRootNode();
                for (let attempt = 0; attempt < 80; attempt += 1) {
                    const marked = (surface as ParentNode).querySelector("[data-entry][data-found]");
                    if (marked) {
                        return getComputedStyle(marked).boxShadow;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                return "nothing was marked";
            });
        expect(lit).toContain("inset");

        // The chip is on screen, in the calendar that was already open — one tab, not two.
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
        await expect(live.getByText(entry).first()).toBeVisible({ timeout: 10_000 });
    });

    /**
     * An appointment that **crosses a week** is several chips, and all of them are the answer.
     *
     * The month draws one bar per week, cut flat where it meets the boundary, because a run has to be
     * readable in a grid whose rows are weeks. They are separate elements carrying the same
     * `data-entry`, and the mark used to be put on whichever came first — so a five-day meeting lit
     * its Thursday-to-Saturday piece and left the Sunday-to-Tuesday one looking like somebody else's
     * appointment.
     */
    test("lights every piece of an entry that crosses a week", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const title = `Diary ${stamp}`;
        const entry = `Spannerly${stamp}`;
        const calendar = await createContainer(admin, fixtureParent, "calendar", title);

        // Starts on a Thursday four months out and runs five days, so it is always cut by a Saturday
        // whatever day this test runs on, and always in a month the calendar does not open on.
        const start = new Date(Date.now() + 1000 * 60 * 60 * 24 * 120);
        start.setDate(start.getDate() + ((4 - start.getDay() + 7) % 7));
        const end = new Date(start);
        end.setDate(end.getDate() + 5);
        const day = (date: Date): string =>
            `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
        const created = await admin.api.post("/api/containers", {
            headers: { authorization: `Bearer ${admin.token}` },
            data: {
                type: "calendar-event",
                parentId: calendar,
                title: entry,
                config: { start: day(start), end: day(end), allDay: true }
            }
        });
        expect(created.status()).toBe(201);
        await waitUntilFindable(admin, entry, ((await created.json()) as { id: string }).id);

        await signIn(page);
        await page.keyboard.press("Control+k");
        await page.getByTestId("search-palette-input").fill(entry);
        const found = entryHit(page, entry);
        await expect(found).toHaveCount(1, { timeout: 15_000 });
        await found.click();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(live.getByRole("button", { name: "Today" })).toBeVisible({ timeout: 15_000 });

        // Counted in the page, for the same reason the other calendar test reads its shadow there: the
        // mark is two seconds long, and two locator assertions in a row is two chances to miss it.
        const marked = await live
            .locator("[data-entry]")
            .first()
            .evaluate(async (element) => {
                const surface = element.closest(".calendar-surface") ?? element.getRootNode();
                for (let attempt = 0; attempt < 80; attempt += 1) {
                    const all = (surface as ParentNode).querySelectorAll("[data-entry]");
                    const lit = (surface as ParentNode).querySelectorAll("[data-entry][data-found]");
                    if (lit.length > 0) {
                        return { all: all.length, lit: lit.length };
                    }
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                return { all: 0, lit: 0 };
            });
        // Two pieces of one run, and both of them lit. The first number is the assertion that the
        // fixture is doing what it says: one chip would make the second one trivially true.
        expect(marked.all).toBe(2);
        expect(marked.lit).toBe(2);
    });

    /**
     * A **library** answers by author and year (ADR 0059, phase 6).
     *
     * The provider that replaces the index's answer with a better-shaped one rather than a different
     * one: a bibliography is searched by two words that must both match across different fields, and
     * by identifiers that prose ranking is bad at. The row has to show *why* it matched, which is the
     * half a field-aware search cannot leave out.
     */
    test("finds a source on a shelf by author and year, and says why", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const title = `Shelf ${stamp}`;
        const library = await createContainer(admin, fixtureParent, "literature-library", title);
        const created = await admin.api.post("/api/containers", {
            headers: { authorization: `Bearer ${admin.token}` },
            data: {
                type: "literature",
                parentId: library,
                title: `Zibblepaper ${stamp}`,
                config: {
                    entryType: "article",
                    citationKey: `zibblekey${stamp}`,
                    fields: { author: "Barto, Andrew G.", year: "2018", journal: "Zibble Quarterly" }
                }
            }
        });
        expect(created.status()).toBe(201);

        await signIn(page);
        await openFixtures(page, title);
        await row(page, title).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(live.getByTestId("container-search")).toHaveCount(0);

        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        // Two words, matching two different fields — which a single-substring filter finds nothing for
        // and which is exactly how somebody narrows a bibliography.
        await panel.getByTestId("container-search-input").fill("barto 2018");

        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(1, { timeout: 15_000 });
        await expect(hits.first()).toContainText(`Zibblepaper ${stamp}`);
        // The evidence: the citation line, with both words marked.
        await expect(hits.first()).toContainText("Barto");
        await expect(hits.first()).toContainText("2018");
        await expect(hits.first().locator("mark")).toHaveCount(2);
    });

    /**
     * The filters, and where they are **not** offered (ADR 0059, phase 6).
     *
     * A filter that is silently ignored makes a result list look like a smaller answer rather than a
     * different question, so the pills exist exactly where the platform's index is answering and
     * nowhere else. Both halves of that are asserted here, because only one of them is visible in the
     * feature that was asked for.
     */
    test("narrows a panel by type, and offers no filters where the container answers itself", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const folderTitle = `Narrow ${stamp}`;
        const shared = `Zibblenarrow${stamp}`;
        const folder = await createContainer(admin, fixtureParent, "directory", folderTitle);
        const documentId = await createContainer(admin, folder, "document", `${shared} document`);
        const drawingId = await createContainer(admin, folder, "excalidraw", `${shared} drawing`);
        await waitUntilFindable(admin, shared, documentId);
        await waitUntilFindable(admin, shared, drawingId);

        await signIn(page);
        await openFixtures(page, folderTitle);
        await row(page, folderTitle).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await expect(panel.getByTestId("search-filters")).toBeVisible();
        await panel.getByTestId("container-search-input").fill(shared);

        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(2, { timeout: 15_000 });

        await panel.getByTestId("filter-type").click();
        await page.getByTestId("search-type-excalidraw").click();
        await page.keyboard.press("Escape");

        await expect(hits).toHaveCount(1, { timeout: 15_000 });
        await expect(hits.first()).toContainText(`${shared} drawing`);

        // And in a document, where the *document* answers `Ctrl+F`, there are no pills at all: it is
        // handed a query and a limit, and a type filter there would do nothing.
        await expandRow(page, folderTitle);
        await row(page, `${shared} document`).dblclick();
        const inDocument = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(inDocument.locator("[data-slot=note-editor]")).toBeVisible({ timeout: 15_000 });
        await page.keyboard.press("Control+f");
        await expect(inDocument.getByTestId("container-search")).toBeVisible();
        await expect(inDocument.getByTestId("search-filters")).toHaveCount(0);
    });

    /**
     * An upstream answer is one list with the duplicates taken out (ADR 0062).
     *
     * A mirror's upstream is asked a question about *its* world and answers about all of it: RocketChat
     * has no idea which of the messages it returns Note holds a copy of, so the recent ones — the ones
     * the mirror has, and the ones a newest-first search puts at the top — came back a second time as
     * things to import. And went on coming back after being imported, because importing one changes
     * nothing the next upstream search can see. There were headings over the two halves for a while,
     * which made the duplication legible and the labels false: a row saying "only on the server" that
     * opened instantly, because it was here all along.
     *
     * So: one list, `already` handed to the provider, and nothing in it twice.
     */
    test("does not offer to import what the index has already returned", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const nestTitle = `Upstream nest ${stamp}`;
        const shared = `Zibbleupstream${stamp}`;

        const nest = await createContainer(admin, fixtureParent, "probe-nest", nestTitle);
        const probeId = await createContainer(admin, nest, "probe", `${shared} probe`);
        await waitUntilFindable(admin, shared, probeId);

        await signIn(page);
        await openFixtures(page, nestTitle);
        await row(page, nestTitle).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await panel.getByTestId("container-search-input").fill(shared);

        /**
         * The fixture answers with two: one echoing the container the index just returned, one that is
         * genuinely elsewhere. Two rows, not three — and no headings between them, because a reader
         * cannot act on the difference and clicking either one opens the thing.
         */
        const hits = panel.getByTestId("container-search-hit");
        await expect(hits).toHaveCount(2, { timeout: 15_000 });
        await expect(hits.filter({ hasText: "again, from upstream" })).toHaveCount(0);
        await expect(panel.getByTestId("container-search-upstream-heading")).toHaveCount(0);
        await expect(panel.getByTestId("container-search-local-heading")).toHaveCount(0);
    });

    /**
     * **An instance that does not reach out** (ADR 0062), from the panel's side.
     *
     * The switch is enforced on the server and the server's refusal is proved without a browser
     * (`instance-settings.test.ts`). What needs one is the half that only exists here: a 403 arriving
     * in the panel is indistinguishable from a mail server that is down, and "could not reach the mail
     * server" is a sentence a reader would act on — they would go and check a server that is fine. So
     * the shell has to know the policy rather than infer it from an error, and this is the assertion
     * that it does.
     *
     * Turned off and back on inside one test because it is instance-wide state; the file's `beforeAll`
     * owns the value everything else here runs under.
     */
    test("says so, rather than blaming the server, when this instance does not search upstream", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const nestTitle = `Policy nest ${stamp}`;
        const shared = `Zibblepolicy${stamp}`;

        const nest = await createContainer(admin, fixtureParent, "probe-nest", nestTitle);
        const probeId = await createContainer(admin, nest, "probe", `${shared} probe`);
        await waitUntilFindable(admin, shared, probeId);

        await setUpstreamSearch(admin, false);
        try {
            await signIn(page);
            await openFixtures(page, nestTitle);
            await row(page, nestTitle).dblclick();

            const live = page.locator("[data-testid=layout-instance][data-visible]");
            await page.keyboard.press("Control+f");
            const panel = live.getByTestId("container-search");
            await panel.getByTestId("container-search-input").fill(shared);

            // The index still answers, and it is the *only* thing that answers: one row, not two.
            await expect(panel.getByTestId("container-search-hit")).toHaveCount(1, { timeout: 15_000 });
            await expect(panel.getByTestId("container-search-upstream-forbidden")).toBeVisible();
            await expect(panel.getByTestId("container-search-upstream-failed")).toHaveCount(0);
        } finally {
            await setUpstreamSearch(admin, true);
        }

        // And back: the same query, the same panel, the upstream row returned and no note about it.
        // A reload rather than a re-search, because the shell reads the policy once per tab.
        await page.reload();
        await expect(page.getByTestId("container-tree")).toBeVisible();
        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(live).toBeVisible();
        /*
         * **The plugin instance, not just the pane.** Upstream hits come from the mounted view's own
         * `searchUpstream` (`state/container-search.ts`), so a search that runs before the instance is
         * registered asks nobody and quietly answers with the index alone — and nothing re-asks when
         * the instance turns up a moment later. The pane's element exists long before that, so waiting
         * on it is waiting for the wrong thing: this is the first frame the *probe's* own view draws.
         */
        await expect(live.getByTestId("probe-nest-heading")).toBeVisible({ timeout: 15_000 });
        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await expect(panel.getByTestId("container-search-input")).toBeVisible();
        await panel.getByTestId("container-search-input").fill(shared);
        await expect(panel.getByTestId("container-search-hit")).toHaveCount(2, { timeout: 15_000 });
        await expect(panel.getByTestId("container-search-upstream-forbidden")).toHaveCount(0);
    });

    /**
     * A **threaded** reply, revealed into the panel it actually lives in.
     *
     * RocketChat keeps a thread's replies out of the channel — they are not in the transcript at all
     * — so revealing one means opening the thread panel on the message that started it and scrolling
     * *there*. The code did that with the wrong id: `threadId` is RocketChat's message id and the
     * thread panel is keyed by the parent's **container** id, so the panel never opened, the reply
     * was never drawn, and every search hit on a threaded message fell back to opening the message
     * alone in a tab — one line of chat with no thread around it.
     *
     * Seeded as containers rather than mirrored, because the view reads the platform's own copy and
     * never talks to RocketChat to draw a room: that is what makes this testable without a server.
     */
    test("opens a chat thread on the reply a search found in it", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const word = `Zibblethread${stamp}`;
        const roomTitle = `thread-room-${stamp}`;

        const server = await createContainer(admin, fixtureParent, "rocketchat-server", `Chat ${stamp}`);
        const group = await seedWithConfig("rocketchat-group", server, "Channels", { group: "channels" });
        const room = await seedWithConfig("rocketchat-channel", group, roomTitle, {
            channelId: `rid-${stamp}`,
            kind: "c",
            reachedStart: true
        });

        const said = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
        // A few lines of room, so the transcript is a transcript. Deliberately few: every one of
        // these is a container plus a body, and so an indexing job, and the suite shares one indexer
        // with every other spec running beside it.
        for (let index = 0; index < 3; index += 1) {
            const filler = await seedWithConfig("rocketchat-message", room, `Filler ${index}`, {
                messageId: `fill-${stamp}-${index}`,
                at: said(400 - index),
                authorName: "Ada Filler",
                username: "ada"
            });
            await writeContent(filler, `Ordinary chatter number ${index}.`);
        }

        const parent = await seedWithConfig("rocketchat-message", room, "About the release", {
            messageId: `parent-${stamp}`,
            at: said(300),
            authorName: "Bo Parent",
            username: "bo",
            replyCount: 1
        });
        await writeContent(parent, "What did we decide about the release?");

        const reply = await seedWithConfig("rocketchat-message", room, `${word} decision`, {
            messageId: `reply-${stamp}`,
            at: said(299),
            authorName: "Cy Reply",
            username: "cy",
            // The whole point: this reply is in the thread, and so in no transcript.
            threadId: `parent-${stamp}`
        });
        await writeContent(reply, `${word} we decided to ship it on the Friday.`);
        await waitUntilFindable(admin, word, reply);

        await signIn(page);
        await openFixtures(page, `Chat ${stamp}`);
        await expandRow(page, `Chat ${stamp}`);
        await expandRow(page, "Channels");
        await row(page, roomTitle).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(live.locator("[data-slot=chat-conversation]")).toBeVisible({ timeout: 20_000 });

        await page.keyboard.press("Control+f");
        const panel = live.getByTestId("container-search");
        await panel.getByTestId("container-search-input").fill(word);
        const hits = panel.getByTestId("container-search-hit");
        await expect(hits.first()).toBeVisible({ timeout: 20_000 });
        await hits.first().click();

        /**
         * The thread panel is open on the parent, and the reply is drawn inside it — neither of which
         * happened before: the panel stayed shut and the shell opened the message in a tab.
         *
         * Scoped to the panel, because the message that *starts* a thread is in both places at once:
         * it is an ordinary line of the transcript as well as the head of the thread.
         */
        const thread = live.locator('aside[aria-label="Thread"]');
        await expect(thread).toBeVisible({ timeout: 20_000 });
        const replyRow = thread.locator(`[data-container-id="${reply}"]`);
        await expect(replyRow).toBeVisible({ timeout: 20_000 });
        await expect(thread.locator(`[data-container-id="${parent}"]`)).toBeVisible();
        // Still one tab: revealed in place, not opened beside.
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);

        /**
         * And the mark re-lights on a second click, mid-fade.
         *
         * A CSS animation runs when the attribute driving it appears, so clicking the same result
         * again changed nothing and looked like a dropped click. Measured on the animation's own
         * clock: it has to go *backwards*.
         */
        const clock = async (): Promise<number> =>
            replyRow.evaluate(
                (element) =>
                    element
                        .getAnimations({ subtree: true })
                        .filter((animation) => "animationName" in animation)
                        .map((animation) => Number(animation.currentTime ?? 0))[0] ?? -1
            );
        await expect(async () => expect(await clock()).toBeGreaterThan(0)).toPass({ timeout: 5_000 });
        await page.waitForTimeout(600);
        const midFade = await clock();
        await hits.first().click();
        /**
         * Running **and** rewound. Both halves are load-bearing: an animation that has finished drops
         * out of `getAnimations` entirely, so "there is no animation" would otherwise read as "it
         * went backwards" and this passed against the very bug it was written for.
         */
        await expect(async () => {
            const now = await clock();
            expect(now, "the mark's animation should still be running").toBeGreaterThanOrEqual(0);
            expect(now, "and should have restarted from the top").toBeLessThan(midFade);
        }).toPass({ timeout: 3_000 });
    });

    /**
     * A draft written somewhere else turns up in the box, without reopening the room.
     *
     * An unsent chat message is a container (§7.7), made the moment somebody engages with the
     * composer. The composer looked for it **once**, when the room was opened — so a window that had
     * the room open before anybody started typing sat there showing the inert placeholder while the
     * container existed and its document was syncing. Closing and reopening the room found it, and
     * from then on the live editing worked perfectly, which is what made it read as a sync problem
     * rather than as a lookup that was never asked a second time.
     *
     * The other machine is played by the API, which is honest about what is being tested: what has to
     * reach this window is a `containerChanged` frame for a new child of the room, and where it came
     * from is not something the composer can tell.
     */
    test("picks up a chat draft another window started, without reopening the room", async ({ page }) => {
        await resetLayout(admin);
        const stamp = Date.now();
        const roomTitle = `draft-room-${stamp}`;
        const said = `Written elsewhere ${stamp}`;

        const server = await createContainer(admin, fixtureParent, "rocketchat-server", `Chat ${stamp}`);
        const group = await seedWithConfig("rocketchat-group", server, "Channels", { group: "channels" });
        const room = await seedWithConfig("rocketchat-channel", group, roomTitle, {
            channelId: `rid-${stamp}`,
            kind: "c",
            reachedStart: true
        });

        await signIn(page);
        await openFixtures(page, `Chat ${stamp}`);
        await expandRow(page, `Chat ${stamp}`);
        await expandRow(page, "Channels");
        await row(page, roomTitle).dblclick();

        const live = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(live.locator("[data-slot=chat-conversation]")).toBeVisible({ timeout: 20_000 });
        // Nobody has engaged with the box: it is the placeholder, and there is no editor at all. That
        // is the state the bug lived in, so it is asserted rather than assumed.
        await expect(live.locator("[data-slot=composer-placeholder]")).toBeVisible({ timeout: 20_000 });
        await expect(live.locator("[data-slot=note-editor]")).toHaveCount(0);

        const draft = await seedWithConfig("rocketchat-draft", room, "Draft message", { threadId: "", draft: true });
        await writeContent(draft, said);

        const editor = live.locator("[data-slot=note-editor] .cm-content").first();
        await expect(editor).toBeVisible({ timeout: 20_000 });
        await expect(editor).toContainText(said, { timeout: 20_000 });
        await expect(live.locator("[data-slot=composer-placeholder]")).toHaveCount(0);
    });

    /**
     * And somebody else's name on that caret fits inside the box it is in.
     *
     * The name is drawn above the caret, and `.cm-scroller` is the only thing that clips it — which is
     * nothing at all on a page and a hard edge a few pixels up in a composer. Measured in a chat
     * room's one-line box: ten pixels of room for a label fourteen tall, so the top of the name was
     * sliced off by the border and it read as a rendering bug rather than as a name.
     *
     * The document editor is the one component behind every writing surface in the product, so the
     * tight case is not an edge case — it is a chat message, a mail reply and a table cell. This is
     * the tightest of them, and the assertion is geometric because that is the only thing that can
     * fail: the label is visible, has the right text and the right colour whether or not its top is
     * through the border.
     */
    test("keeps a colleague's name inside the box their caret is in", async ({ browser }) => {
        test.setTimeout(90_000);
        await resetLayout(admin);
        const stamp = Date.now();
        const roomTitle = `caret-room-${stamp}`;

        const server = await createContainer(admin, fixtureParent, "rocketchat-server", `Chat ${stamp}`);
        const group = await seedWithConfig("rocketchat-group", server, "Channels", { group: "channels" });
        const room = await seedWithConfig("rocketchat-channel", group, roomTitle, {
            channelId: `rid-${stamp}`,
            kind: "c",
            reachedStart: true
        });
        // Seeded, so both windows find the same box already open rather than racing to make one.
        const draft = await seedWithConfig("rocketchat-draft", room, "Draft message", { threadId: "", draft: true });
        await writeContent(draft, "test does this work");

        const first = await browser.newContext();
        const second = await browser.newContext();
        const pageOne = await first.newPage();
        const pageTwo = await second.newPage();

        async function openTheRoom(page: Page): Promise<void> {
            await signIn(page);
            await openFixtures(page, `Chat ${stamp}`);
            await expandRow(page, `Chat ${stamp}`);
            await expandRow(page, "Channels");
            await row(page, roomTitle).dblclick();
            const live = page.locator("[data-testid=layout-instance][data-visible]");
            await expect(live.locator("[data-slot=chat-conversation]")).toBeVisible({ timeout: 20_000 });
            await expect(live.locator("[data-slot=note-editor] .cm-content").first()).toBeVisible({
                timeout: 20_000
            });
        }

        try {
            await openTheRoom(pageOne);
            await openTheRoom(pageTwo);

            // One window puts its caret on the composer's only line, which is the tight case: there is
            // no line above it, only the box's own padding.
            const composerOne = pageOne
                .locator("[data-testid=layout-instance][data-visible] [data-slot=note-editor] .cm-content")
                .first();
            await composerOne.locator(".cm-line").first().click();
            await pageOne.keyboard.press("End");

            const caret = pageTwo
                .locator("[data-testid=layout-instance][data-visible] [data-slot=note-editor] .loro-cursor")
                .first();
            await expect(caret).toBeVisible({ timeout: 20_000 });

            /**
             * How far the label's top edge is *above* the top of the box that clips it. Zero or less
             * is the whole assertion; before the lift was capped this was 4.
             *
             * The label is a pseudo-element and has no box of its own to ask for, so it is measured
             * the way it is drawn: the caret's rectangle, plus the `top` the stylesheet resolved.
             */
            const overshoot = async (): Promise<number> =>
                caret.evaluate((node) => {
                    const scroller = node.parentElement!.closest(".cm-scroller")!;
                    const clip = scroller.getBoundingClientRect().top + scroller.clientTop;
                    const labelTop =
                        node.getBoundingClientRect().top + parseFloat(getComputedStyle(node, "::after").top);
                    return Math.round(clip - labelTop);
                });
            await expect.poll(overshoot, { timeout: 20_000 }).toBeLessThanOrEqual(0);

            // And it is a name, not an empty tag that would pass the measurement above trivially.
            await expect
                .poll(
                    async () => caret.evaluate((node) => getComputedStyle(node, "::after").getPropertyValue("content")),
                    { timeout: 20_000 }
                )
                .toBe(`"${adminName}"`);
        } finally {
            await first.close();
            await second.close();
        }
    });
});
