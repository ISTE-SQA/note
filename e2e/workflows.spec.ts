import { expect, test, type Page } from "@playwright/test";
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
 * The workflow canvas, in a real browser (ADR 0037).
 *
 * The server's own suite covers the runner exhaustively — the branch, the skip, the park, the
 * subscriptions — against a real Postgres and with no browser. What only a browser can answer is
 * whether the **canvas** does what the model says: that a picked step becomes a box, that a wire can
 * be drawn between two ports and refused between two that do not fit, that a node's configuration
 * lands in the CRDT with no save button anywhere, and that pressing Run produces a run.
 *
 * Every one of those was broken at some point while this was being built, and every one of them was
 * invisible to a green type-check: the first version of "add a step" threw inside `structuredClone`
 * because the template was a reactive proxy, and the canvas simply did nothing.
 */

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

/**
 * Opens a container by **clicking its row**.
 *
 * `page.goto("/c/<id>")` does not work here: the shell restores its view group on boot and navigates
 * to whatever tab was last active, so the address is replaced a moment after the page loads and the
 * pane shows something else entirely.
 */
async function open(page: Page, title: string): Promise<void> {
    await expect(page.getByTestId("container-tree")).toBeVisible();
    // `expandRow` rather than a bare click, which is not idempotent: a treeitem is only the row now
    // that the tree is flat, so clicking one that is already open *shuts* it. It used to be the row
    // plus the box its children sat in, and a click at its centre landed in that box and did nothing.
    await expandRow(page, testsRoot);
    await revealRow(page, title);
    await page.getByText(title, { exact: true }).first().click();
}

/** The handle for one port of one node, which is what a wire is drawn between. */
function port(page: Page, nodeIndex: number, portId: string) {
    return page.locator('[data-testid^="workflow-node-"]').nth(nodeIndex).locator(`[data-port="${portId}"]`);
}

/**
 * Draws a wire, with pointer events rather than a drag-and-drop helper.
 *
 * vue-flow's handles listen for `mousedown` and then track `mousemove`/`mouseup` on the document — it
 * is not HTML5 drag-and-drop — so an ordinary mouse gesture is the real thing here. Two details are
 * not optional, and both cost a run to find:
 *
 *  - **A beat after the press.** The library reads the pane's bounds on pointer-down and starts
 *    tracking from there; a `down` and a `move` dispatched in the same frame leave it with no
 *    connection in flight and the wire silently does not attach.
 *  - **Re-aim before releasing.** A connection in progress **auto-pans** the canvas, so the target
 *    handle moves out from under a pointer aimed at where it was when the drag began. Measuring the
 *    target again at the end is what makes the release land on it.
 *  - **Check that the press was taken.** The beat above is a number of milliseconds, and on a loaded
 *    machine — the whole suite at four workers — it is sometimes not enough: the press lands while
 *    the canvas is still settling, or is eaten by Chromium's drag interception (see the click in the
 *    dropped-container test), and no connection starts. vue-flow draws the rubber band as soon as it
 *    has accepted one, so that is the thing to wait for, and a press that was not taken is worth
 *    making once more rather than reporting ten seconds later as an edge that does not exist.
 */
async function wire(page: Page, from: ReturnType<typeof port>, to: ReturnType<typeof port>): Promise<void> {
    const source = await from.boundingBox();
    const target = await to.boundingBox();
    expect(source, "the source handle has to be on screen").toBeTruthy();
    expect(target, "the target handle has to be on screen").toBeTruthy();

    const connectionLine = page.locator(".vue-flow__connectionline");
    let started = false;
    for (let attempt = 0; attempt < 2 && !started; attempt += 1) {
        // Re-measured each time: a canvas that was still fitting its view when the first press landed
        // has moved the handle since.
        const handle = (await from.boundingBox()) ?? source;
        await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(50);
        await page.mouse.move((handle!.x + target!.x) / 2, (handle!.y + target!.y) / 2, { steps: 10 });
        started = await connectionLine
            .waitFor({ state: "attached", timeout: 1000 })
            .then(() => true)
            .catch(() => false);
        if (!started) {
            // Nothing is in flight, so this release lands on empty canvas and starts nothing.
            await page.mouse.up();
        }
    }
    expect(started, "the canvas never began a connection from this handle").toBe(true);

    await page.mouse.move(target!.x + target!.width / 2, target!.y + target!.height / 2, { steps: 10 });

    const settled = (await to.boundingBox()) ?? target;
    await page.mouse.move(settled!.x + settled!.width / 2, settled!.y + settled!.height / 2, { steps: 4 });
    await page.waitForTimeout(50);
    await page.mouse.up();
    await page.waitForTimeout(150);
}

/**
 * A point on the canvas with nothing on it, searched from the bottom-right corner inwards.
 *
 * Clicking the canvas is how a test clears the selection, and the corner is the obvious place to aim
 * — but the canvas fits its graph to the pane, so where the boxes and the wires between them end up
 * is a function of how many there are and how wide the pane is, and a fixed inset lands on one often
 * enough to matter. Clicking a box or a wire *selects* it, the panel stays on that step's
 * properties, and the assertion reads as the shell having failed to move the tab strip back.
 *
 * Asked of the browser rather than worked out from bounding boxes: an edge is a path whose box is
 * the rectangle between its two ends, which covers most of a small graph and is empty nearly
 * everywhere inside. `elementFromPoint` is the same question the click itself will ask, and it is
 * asked through the shadow root the plugin's view lives in.
 */
async function emptyCanvasPoint(page: Page): Promise<{ x: number; y: number }> {
    const pane = (await page.locator(".vue-flow__pane").boundingBox())!;
    for (let inset = 30; inset < Math.min(pane.width, pane.height); inset += 25) {
        const x = pane.x + pane.width - inset;
        const y = pane.y + pane.height - inset;
        const clear = await page.evaluate(
            ([px, py]) => {
                let element = document.elementFromPoint(px, py);
                while (element?.shadowRoot) {
                    const inner = element.shadowRoot.elementFromPoint(px, py);
                    if (!inner || inner === element) {
                        break;
                    }
                    element = inner;
                }
                return Boolean(
                    element &&
                    element.closest(".vue-flow") &&
                    !element.closest(".vue-flow__node") &&
                    !element.closest(".vue-flow__edge")
                );
            },
            [x, y]
        );
        if (clear) {
            return { x, y };
        }
    }
    throw new Error("every point along the diagonal has a step or a wire on it");
}

async function addStep(page: Page, templateId: string, search?: string): Promise<void> {
    await page.getByTestId("workflow-tab-add").click();
    if (search) {
        await page.getByTestId("workflow-picker-search").fill(search);
    }
    await page.getByTestId(`workflow-template-${templateId}`).click();
}

test.describe("the workflow canvas", () => {
    test("draws a graph, refuses a wrong wire, and runs it", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Canvas ${Date.now()}`;
        const workflowId = await createContainer(admin, parent, "workflow", title);

        await signIn(page);
        await open(page, title);
        await expect(page.getByTestId("workflow-view")).toBeVisible();

        // The picker is the server's catalogue, so its presence is also the route working. A row is
        // the step's **name and nothing else** — the sentence explaining it is on hover, because a
        // list of thirty two-line rows is four screens of explanation to scan for one word.
        const manual = page.getByTestId("workflow-template-trigger:manual");
        await expect(manual).toBeVisible();
        await expect(manual).toHaveText("Run by hand");

        // A graph with no trigger cannot run, and the canvas says so rather than letting Run be
        // pressed and fail somewhere the person cannot see.
        await addStep(page, "notify", "notify");
        await expect(page.getByTestId("workflow-fatal")).toContainText(/trigger/i);
        await expect(page.getByTestId("workflow-run")).toBeDisabled();

        await addStep(page, "trigger:manual", "hand");
        await expect(page.locator('[data-testid^="workflow-node-"]')).toHaveCount(2);
        await expect(page.getByTestId("workflow-fatal")).toBeHidden();

        // Nodes are drawn in id order and ids are uuidv7, so the notify node is the first of the two.
        const notify = 0;
        const trigger = 1;

        // Frame the pair before wiring. A handle near the edge of a narrow pane is one the canvas
        // auto-pans away from mid-drag, and a wire aimed at where it used to be lands on nothing.
        await page.getByTestId("workflow-fit").click();
        await page.waitForTimeout(300);

        // A wrong wire: the trigger's `time` is text and `About` takes a container. The canvas
        // refuses it **while the pointer is moving**, so nothing attaches — as against letting it
        // land and then complaining, which is a gesture that reads as a bug.
        await wire(page, port(page, trigger, "time"), port(page, notify, "container"));
        await expect(page.locator(".vue-flow__edge")).toHaveCount(0);

        // A right one: the trigger's `time` into the notify's `Title`, which is text.
        await wire(page, port(page, trigger, "time"), port(page, notify, "title"));
        await expect(page.locator(".vue-flow__edge")).toHaveCount(1);

        /*
         * And it is orthogonal from the moment it exists.
         *
         * A wire used to be a bezier until somebody bent it, which made "curved" mean nothing except
         * "nobody has touched this" — a fact about the editing history rather than about the graph,
         * drawn as though it were a distinction. `C` is the bezier command; a right-angled route is
         * lines and quarter-circle corners.
         */
        const drawn = await page.locator("path.vue-flow__edge-path").first().getAttribute("d");
        expect(drawn, "a wire is orthogonal as soon as it is drawn").not.toContain("C");

        // Configuration is written straight into the CRDT — there is no save button to press.
        await page.locator('[data-testid^="workflow-node-"]').nth(notify).click();
        await page.getByTestId("workflow-node-label").fill("Tell me");
        await page.getByTestId("workflow-node-label").blur();
        await expect(page.locator('[data-testid^="workflow-node-"]').nth(notify)).toContainText("Tell me");

        /*
         * How the notification will look (ADR 0053), set from inside the plugin.
         *
         * Two things only a browser can answer. The swatches are the shell's eight palette *names*
         * drawn against `--note-label-*` tokens defined on `:root` — inherited across the shadow
         * boundary, which is the sort of thing that either works or leaves eight colourless circles.
         * And the icon grid is the **shell's**, reached through `ui.pickIcon`: it opens in the shell's
         * DOM over a panel mounted in a shadow root, so a dialog that failed to portal out would be
         * clipped inside the side panel with nothing to click.
         */
        await page.locator('[data-testid="workflow-notify-color"][data-color="amber"]').click();
        await expect(page.locator('[data-testid="workflow-notify-color"][data-color="amber"]')).toHaveAttribute(
            "aria-pressed",
            "true"
        );
        await page.getByTestId("workflow-notify-icon").click();
        await expect(page.getByTestId("icon-picker")).toBeVisible();
        await page.getByTestId("icon-picker-filter").fill("triangle-exclamation-point");
        await page.getByTestId("icon-picker-option").first().click();
        // The button says which one, by name — the panel is not allowed to look as though nothing
        // happened, which is what it did while the choice went somewhere the button did not read.
        await expect(page.getByTestId("workflow-notify-icon")).toContainText("triangle-exclamation-point");
        // Waited for, not assumed: a reka dialog holds `pointer-events: none` on the body until it has
        // finished closing, and the very next thing this test does is click the canvas.
        await expect(page.getByTestId("icon-picker")).toBeHidden();

        /*
         * Clicking a box moved the panel to its properties, so clicking away has to move it back.
         *
         * The content already did — the picker returns the moment nothing is selected — and the *tab
         * strip* did not, so the underline stayed on a `Step` that was now disabled and could not be
         * clicked off. The panel and the tab claiming to name it disagreed, which is the sort of thing
         * only a browser can be asked.
         */
        await expect(page.getByTestId("workflow-tab-step")).toHaveAttribute("data-state", "active");
        const empty = await emptyCanvasPoint(page);
        await page.mouse.click(empty.x, empty.y);
        await expect(page.getByTestId("workflow-tab-add")).toHaveAttribute("data-state", "active");
        await expect(page.getByTestId("workflow-picker-search")).toBeVisible();

        // And it survives a reload, which is what "written into the document" means.
        //
        // The wait is for the *server*, not for the browser: the shell ships a CRDT update over the
        // socket and a reload a few milliseconds later races it. Asserting the platform's own text
        // projection of the graph is the cheapest way to know the write has landed — and it checks
        // the projection at the same time.
        await expect
            .poll(
                async () => {
                    const response = await admin.api.get(`/api/containers/${workflowId}/text`, {
                        headers: { authorization: `Bearer ${admin.token}` }
                    });
                    return ((await response.json()) as { text: string }).text;
                },
                { timeout: 10000 }
            )
            .toMatch(/Tell me.*after/is);

        await page.reload();
        await expect(page.getByTestId("workflow-view")).toBeVisible();
        await expect(page.locator('[data-testid^="workflow-node-"]')).toHaveCount(2);
        await expect(page.locator(".vue-flow__edge")).toHaveCount(1);
        await expect(page.getByText("Tell me")).toBeVisible();

        // Run it. The button answers 202 and the run appears in the history a moment later.
        await page.getByTestId("workflow-run").click();
        await page.getByTestId("workflow-tab-runs").click();
        await expect(page.locator('[data-testid^="workflow-run-"]').first()).toBeVisible({ timeout: 15000 });
        await expect(page.locator('[data-testid^="workflow-run-"]').first()).toContainText(/finished|running/i);

        // And the run's notification carries what was chosen in the panel — the far end of a value
        // that travelled panel → CRDT → runner → row.
        await expect
            .poll(
                async () => {
                    const response = await admin.api.get("/api/notifications?limit=10", {
                        headers: { authorization: `Bearer ${admin.token}` }
                    });
                    const { items } = (await response.json()) as {
                        items: { icon: string | null; color: string | null }[];
                    };
                    return items.map((item) => `${item.icon}/${item.color}`);
                },
                { timeout: 15000 }
            )
            .toContain("triangle-exclamation-point/amber");

        // Selecting the run replays it onto the canvas: the boxes take their own outcomes.
        await page.locator('[data-testid^="workflow-run-"]').first().click();
        await expect(page.locator('[data-node-kind="notify"]')).toContainText(/Tell me|\d{4}-\d{2}-\d{2}|:/);

        /*
         * And clicking a box lets go of it too.
         *
         * Clicking a step moves the panel to `Step`, which is leaving the `Runs` tab by another door
         * — and it used to leave the *canvas* dressed as the run: green rings on every box, an old
         * summary under each label, while the panel beside them described the step as it is now.
         * Nothing on screen said which of the two you were reading.
         */
        await page.locator('[data-node-kind="notify"]').click();
        await expect(page.getByTestId("workflow-tab-step")).toHaveAttribute("data-state", "active");
        await expect(page.locator(".vue-flow__node .ring-chart-2")).toHaveCount(0);

        // And so does leaving the tab. Both selections are *drawn on the canvas*, so a tab that kept
        // its selection after being left meant a canvas showing an hour-old run to somebody who had
        // no way of asking it to stop — the only way out was to find the row and click it again.
        await page.getByTestId("workflow-tab-runs").click();
        await page.locator('[data-testid^="workflow-run-"]').first().click();
        // Re-selected, so the next assertion is about the tab and not about a canvas that was already
        // bare. Not a fixed count: how many boxes ran is this graph's business, not this rule's.
        await expect(page.locator(".vue-flow__node .ring-chart-2")).not.toHaveCount(0);
        await page.getByTestId("workflow-tab-add").click();
        await expect(page.locator(".vue-flow__node .ring-chart-2")).toHaveCount(0);
        // Add lets go of the step too, so the tab that needs one is disabled again.
        await expect(page.getByTestId("workflow-tab-step")).toBeDisabled();
    });

    /**
     * A container dropped onto the canvas, and what it makes knowable (ADR 0037).
     *
     * Two things only a browser can answer. First that the **drop lands on the canvas at all**: the
     * pane takes container drops before whatever is under it, to open them in a tab, and it only
     * lets one through to a view that has claimed its own middle — a rule that is a boolean in a
     * plugin's registration and invisible to every other kind of test. Second that the placement
     * check the planner now does is wired to something a person sees: a folder wired into a create
     * step gives the parent a *type*, and a type nobody may create there is a red line under the box
     * before anything has run.
     */
    test("takes a container dropped from the sidebar, and says where a step may make one", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const stamp = Date.now();
        const title = `Dropping ${stamp}`;
        const page$ = `Page ${stamp}`;
        await createContainer(admin, parent, "workflow", title);
        await createContainer(admin, parent, "document", page$);

        await signIn(page);
        await open(page, title);
        const canvas = page.getByTestId("workflow-view");
        await expect(canvas).toBeVisible();

        await addStep(page, "operate:create_container", "create container");
        await expect(page.locator('[data-testid^="workflow-node-"]')).toHaveCount(1);

        // The gesture: the sidebar row onto the canvas. It becomes a node naming that container,
        // wearing its type's icon and its title.
        await page
            .getByRole("treeitem", { name: page$, exact: true })
            .first()
            .dragTo(canvas, { targetPosition: { x: 220, y: 480 } });
        const dropped = page.locator('[data-node-kind="container"]');
        await expect(dropped).toHaveCount(1);
        await expect(dropped).toContainText(page$);
        // A value, not a step: it waits for nothing and finishes at no particular moment.
        await expect(dropped.locator('[data-port="after"]')).toHaveCount(0);
        await expect(dropped.locator('[data-port="container"]')).toHaveCount(1);

        // And there is no second way to answer the same question. A container input is wired or it is
        // nothing; the panel's picker for one is gone.
        await page.locator('[data-node-kind="operate"]').first().click();
        await expect(page.getByTestId("workflow-binding-parentId")).toHaveCount(0);

        await page.waitForTimeout(300);
        const src = dropped.locator('[data-port="container"]');
        const dst = page.locator('[data-node-kind="operate"]').first().locator('[data-port="parentId"]');
        /*
         * One click on empty canvas before the wire, and it is not decoration.
         *
         * Playwright drives an HTML5 drag through Chromium's drag interception, which the browser
         * stays in until an ordinary pointer event arrives. The first `mousedown` after a drop is
         * swallowed by it — so a connection begun immediately after one silently does not start, the
         * wire never attaches, and nothing anywhere says why. A person's mouse is already up by then;
         * this is the test putting the browser back where a person's would be.
         */
        const pane = (await page.locator(".vue-flow__pane").boundingBox())!;
        await page.mouse.click(pane.x + pane.width - 40, pane.y + pane.height - 40);
        await page.waitForTimeout(200);

        // Three required inputs, none of them answered, so three red stars.
        const create = page.locator('[data-node-kind="operate"]').first();
        await expect(create.locator("span.text-destructive")).toHaveCount(3);

        await wire(page, src, dst);
        await expect(page.locator(".vue-flow__edge")).toHaveCount(1);

        // A requirement that has been met is not a complaint. The star stays — it says the input is
        // not optional, which is worth knowing either way — and the red goes, because red on this
        // canvas is the colour of the sentences under a box saying what is wrong with it.
        await expect(create.locator("span.text-destructive")).toHaveCount(2);

        // Now both ends are known, so the rule can be applied without running anything: a folder does
        // not go inside a page.
        await create.click();
        // `type` is an ordinary text input with a dot on the box, until it is answered in the panel.
        await expect(create.locator('[data-port="type"].target')).toHaveCount(1);
        await page.getByTestId("workflow-create-type").click();
        await page.getByRole("option", { name: "Directory", exact: true }).click();
        await expect(create).toContainText("A Directory cannot be created in a Document.");

        // And then it has none: a value set inside the node is not a thing to aim a wire at, which is
        // what makes "one answer per port" a property of the picture rather than a rule that fires
        // after somebody has drawn a second one.
        await expect(create.locator('[data-port="type"].target')).toHaveCount(0);
        // The row survives, so the input has not silently vanished — it is greyed instead.
        await expect(create).toContainText("Type");

        // ...and a page does, so the line goes away. The check is a fact about the graph, not a
        // warning that sticks.
        await page.getByTestId("workflow-create-type").click();
        await page.getByRole("option", { name: "Document", exact: true }).click();
        await expect(create).not.toContainText("cannot be created");
    });

    test("tidies the boxes, left to right, in one change to the document", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Arrange ${Date.now()}`;
        await createContainer(admin, parent, "workflow", title);

        await signIn(page);
        await open(page, title);
        await expect(page.getByTestId("workflow-view")).toBeVisible();

        await addStep(page, "notify", "notify");
        await addStep(page, "trigger:manual", "hand");
        await expect(page.locator('[data-testid^="workflow-node-"]')).toHaveCount(2);

        // Nodes are drawn in id order and ids are uuidv7, so the notify is the first of the two — and
        // it was added *before* the trigger, which is what makes this worth asserting: after tidying,
        // the trigger has to be to the left of the thing it feeds, whatever order they arrived in.
        await page.getByTestId("workflow-fit").click();
        await page.waitForTimeout(300);
        await wire(page, port(page, 1, "time"), port(page, 0, "title"));
        await expect(page.locator(".vue-flow__edge")).toHaveCount(1);

        await page.getByTestId("workflow-arrange").click();
        await page.waitForTimeout(600);

        const left = async (index: number): Promise<number> => {
            const box = await page.locator('[data-testid^="workflow-node-"]').nth(index).boundingBox();
            return box!.x;
        };
        expect(await left(1)).toBeLessThan(await left(0));

        // It is a change to the *document*, so it survives a reload — a tidy that only moved the
        // canvas would come back untidy and look like it had not worked.
        const positions = [await left(0), await left(1)];
        await page.reload();
        await expect(page.getByTestId("workflow-view")).toBeVisible();
        await expect(page.locator('[data-testid^="workflow-node-"]')).toHaveCount(2);
        expect(await left(1)).toBeLessThan(await left(0));
        expect(Math.abs((await left(0)) - positions[0]!)).toBeLessThan(4);
    });

    /**
     * Running a graph that starts at an event.
     *
     * The server's own suite asserts that the payload reaches the trigger's ports and that the other
     * doors are skipped. What only a browser can answer is whether pressing Run **asks** — a graph
     * whose only trigger is `container.created` used to run straight away, with nothing delivered, and
     * report that it had finished having done nothing at all.
     */
    test("asks which event to pretend, and runs the graph with it", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Simulate ${Date.now()}`;
        await createContainer(admin, parent, "workflow", title);

        await signIn(page);
        await open(page, title);
        await expect(page.getByTestId("workflow-view")).toBeVisible();

        await addStep(page, "notify", "notify");
        await addStep(page, "trigger:container.created", "created");
        await expect(page.locator('[data-testid^="workflow-node-"]')).toHaveCount(2);
        await page.getByTestId("workflow-fit").click();
        await page.waitForTimeout(300);
        await wire(page, port(page, 1, "title"), port(page, 0, "title"));
        await expect(page.locator(".vue-flow__edge")).toHaveCount(1);

        await page.getByTestId("workflow-run").click();
        const dialog = page.getByTestId("workflow-simulate");
        await expect(dialog).toBeVisible();

        // The wired port is the form; the rest of what the trigger delivers is behind a fold, because
        // nine boxes for the two a graph reads is a wall somebody scrolls past.
        await expect(dialog.getByText("Everything else this trigger delivers")).toBeVisible();

        // The container port is a picker rather than a box to paste a uuid into, and what it picked
        // is shown by name. It is behind the fold because this graph does not read it.
        await dialog.getByText("Everything else this trigger delivers").click();
        await dialog.getByTestId("container-field-pick").first().click();
        const picker = page.locator("[data-slot=container-picker]");
        await expect(picker).toBeVisible();
        await picker.getByTestId("picker-input").fill(title);
        const option = picker.locator("[data-slot=picker-option]").filter({ hasText: title }).first();
        await expect(option).toBeVisible();
        await option.click();
        await expect(picker).toBeHidden();
        await expect(dialog.getByTestId("container-field-pick").first()).toHaveText(title);

        const announcement = `Simulated ${Date.now()}`;
        await dialog.getByTestId("workflow-simulate-title").fill(announcement);
        await dialog.getByTestId("workflow-simulate-run").click();

        // Answering it moves to the history, and the run says it was a simulation rather than a
        // delivery — a test today must not read as a real event next month.
        await expect(page.locator('[data-testid^="workflow-run-"]').first()).toContainText(/simulated/i, {
            timeout: 15000
        });
        await page.locator('[data-testid^="workflow-run-"]').first().click();
        await expect(page.locator('[data-node-kind="notify"]')).toContainText(announcement, { timeout: 15000 });
    });

    /**
     * Ctrl-Z on the canvas.
     *
     * The counts on `workflow-view` are the assertion, because they come from the **document** rather
     * than from vue-flow's store: a canvas that redrew without the graph having changed would pass a
     * test that counted boxes on screen.
     *
     * Each step is added, and the wire drawn, as its own gesture — so each is one press of Ctrl-Z.
     * That is a decision (`useWorkflowGraph.ts`), not an accident of timing: the merge window that
     * makes a typed prompt one undo step is turned off for the gestures.
     */
    test("takes back a wire and a step, and puts them back", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Undo ${Date.now()}`;
        const workflowId = await createContainer(admin, parent, "workflow", title);

        await signIn(page);
        await open(page, title);
        const view = page.getByTestId("workflow-view");
        await expect(view).toBeVisible();

        await addStep(page, "notify", "notify");
        await addStep(page, "trigger:manual", "hand");
        await expect(view).toHaveAttribute("data-node-count", "2");

        await page.getByTestId("workflow-fit").click();
        await page.waitForTimeout(300);
        await wire(page, port(page, 1, "time"), port(page, 0, "title"));
        await expect(view).toHaveAttribute("data-edge-count", "1");

        // The canvas has to be the thing listening, which is what clicking it says. The top *right*
        // of the pane: the toolbar floats over the left corner, and the fit has just put both boxes
        // in the middle.
        const pane = (await page.locator(".vue-flow__pane").boundingBox())!;
        await page.mouse.click(pane.x + pane.width - 30, pane.y + 30);
        await page.keyboard.press("Control+z");
        await expect(view).toHaveAttribute("data-edge-count", "0");
        await expect(view).toHaveAttribute("data-node-count", "2");

        await page.keyboard.press("Control+z");
        await expect(view).toHaveAttribute("data-node-count", "1");

        await page.keyboard.press("Control+y");
        await expect(view).toHaveAttribute("data-node-count", "2");
        await page.keyboard.press("Control+y");
        await expect(view).toHaveAttribute("data-edge-count", "1");

        /**
         * And it is the document that changed, not the picture of it — so the document has to have
         * **reached the server** before the reload asks it for one.
         *
         * `data-edge-count` is this window's own graph, and a redo a few milliseconds old may still
         * be in the socket: the reload then asks the API for a workflow whose wire it has not been
         * told about yet, and the answer is an honest `data-edge-count="0"` (one run in twelve,
         * 2026-09-03). Waited for through the projection door the way the run test above does, since
         * a wire is written into the text as an "after" clause
         * (`packages/container-model/src/workflow-text.ts`).
         */
        await expect
            .poll(
                async () => {
                    const response = await admin.api.get(`/api/containers/${workflowId}/text`, {
                        headers: { authorization: `Bearer ${admin.token}` }
                    });
                    return ((await response.json()) as { text: string }).text;
                },
                { timeout: 10000 }
            )
            .toMatch(/, after /i);

        await page.reload();
        await expect(page.getByTestId("workflow-view")).toHaveAttribute("data-edge-count", "1");
        await expect(page.getByTestId("workflow-view")).toHaveAttribute("data-node-count", "2");
    });

    test("only offers what the instance has, and never an operation the agent may not do", async ({ page }) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Catalogue ${Date.now()}`;
        await createContainer(admin, parent, "workflow", title);

        await signIn(page);
        await open(page, title);
        await expect(page.getByTestId("workflow-view")).toBeVisible();

        await page.getByTestId("workflow-picker-search").fill("send");
        // ADR 0035: a `never` operation is "not offered" — no tool, no dialog, and no picker row. It
        // is enforced by `registry.offered()` rather than by a rule in the editor, which is exactly
        // why it is worth asserting from the outside.
        await expect(page.getByTestId("workflow-template-operate:mail.send")).toHaveCount(0);

        await page.getByTestId("workflow-picker-search").fill("delete");
        const remove = page.getByTestId("workflow-template-operate:delete_container");
        await expect(remove).toBeVisible();
        await remove.click();
        // A `confirm` operation says so on the box, because ADR 0037's promise is that a graph's
        // authority is readable without running it — and since ADR 0035 what it says is that it will
        // go ahead, which is the fact somebody drawing a graph most needs off the picture.
        await expect(page.locator('[data-node-kind="operate"]')).toContainText("runs without asking");
    });
});
