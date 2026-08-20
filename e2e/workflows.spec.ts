import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    resetLayout,
    testsRoot,
    testsRootId
} from "./fixtures.js";

/**
 * The workflow canvas, in a real browser (Note.md §8.2, ADR 0037).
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
    await page.getByRole("button", { name: "Sign in" }).click();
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
    await page.getByRole("treeitem", { name: testsRoot, exact: true }).first().click();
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
 */
async function wire(page: Page, from: ReturnType<typeof port>, to: ReturnType<typeof port>): Promise<void> {
    const source = await from.boundingBox();
    const target = await to.boundingBox();
    expect(source, "the source handle has to be on screen").toBeTruthy();
    expect(target, "the target handle has to be on screen").toBeTruthy();

    await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(50);
    await page.mouse.move((source!.x + target!.x) / 2, (source!.y + target!.y) / 2, { steps: 10 });
    await page.mouse.move(target!.x + target!.width / 2, target!.y + target!.height / 2, { steps: 10 });

    const settled = (await to.boundingBox()) ?? target;
    await page.mouse.move(settled!.x + settled!.width / 2, settled!.y + settled!.height / 2, { steps: 4 });
    await page.waitForTimeout(50);
    await page.mouse.up();
    await page.waitForTimeout(150);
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

        // The picker is the server's catalogue, so its presence is also the route working.
        await expect(page.getByTestId("workflow-template-trigger:manual")).toBeVisible();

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

        // Configuration is written straight into the CRDT — there is no save button to press.
        await page.locator('[data-testid^="workflow-node-"]').nth(notify).click();
        await page.getByTestId("workflow-node-label").fill("Tell me");
        await page.getByTestId("workflow-node-label").blur();
        await expect(page.locator('[data-testid^="workflow-node-"]').nth(notify)).toContainText("Tell me");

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

        // Selecting the run replays it onto the canvas: the boxes take their own outcomes.
        await page.locator('[data-testid^="workflow-run-"]').first().click();
        await expect(page.locator('[data-node-kind="notify"]')).toContainText(/Tell me|\d{4}-\d{2}-\d{2}|:/);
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
        // authority is readable without running it.
        await expect(page.locator('[data-node-kind="operate"]')).toContainText("asks first");
    });
});
