import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    resetLayout,
    testsRootId,
    type Admin
} from "./fixtures.js";

/**
 * Milestone 6's acceptance criterion, as far as a browser can see it: *a question reaches the agent,
 * the agent uses a tool, and the answer and its tool calls end up in a transcript that survives.*
 *
 * The model is the mock provider (`LLM_PROVIDER=mock`, the development default), which always searches
 * once before answering. That is deliberate: what is being tested is the wiring — the WS channel, the
 * streaming, the tool round, the tree, the persistence — and a real model would make every assertion
 * here a coin flip while testing none of it.
 *
 * The tree is the part worth the most care, because it is what a chat UI is usually missing: editing a
 * prompt must *branch* rather than overwrite, the switcher must bring a whole conversation back, and a
 * fork must be a container of its own.
 */
async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

/** The conversation in the panel, as opposed to one open in a pane — the fork test has both. */
function panel(page: Page) {
    return page.getByTestId("agent-panel");
}

/** Opens the panel on a chat of this test's own, so no run inherits the last one's conversation. */
async function openAgent(page: Page): Promise<void> {
    await page.getByTestId("shell-agent-button").click();
    await expect(panel(page)).toBeVisible();
    await page.getByTestId("agent-new").click();
    await expect(panel(page).getByTestId("chat-message")).toHaveCount(0);
}

/**
 * Sends a prompt and waits for the answer to settle.
 *
 * `echo …` is the mock provider's no-tools path: it answers with the rest of the line. Everything
 * else makes it search first, which is how the tool round is exercised.
 */
async function ask(page: Page, text: string): Promise<void> {
    const messages = panel(page).getByTestId("chat-message");
    const before = await messages.count();
    await panel(page).getByTestId("agent-composer").fill(text);
    await panel(page).getByTestId("agent-composer").press("Enter");
    // Both halves matter: the prompt and its answer are two messages, and the answer is only settled
    // once the stop button is gone. Waiting on the send button alone would return before the turn had
    // even started, and the next prompt would be typed into a composer that is about to be disabled.
    await expect(messages).toHaveCount(before + 2, { timeout: 30_000 });
    await expect(panel(page).getByTestId("agent-stop")).toHaveCount(0, { timeout: 30_000 });
}

let admin: Admin;
let fixtureParent: string;

test.beforeAll(async () => {
    admin = await adminApi();
    fixtureParent = await testsRootId(admin);
});

test.afterAll(async () => {
    await admin.api.dispose();
});

test.describe("the agent", () => {
    test("answers a question, using a tool, and keeps the transcript across a reload", async ({ page }) => {
        const needle = `Agent haystack ${Date.now()}`;
        await createContainer(admin, fixtureParent, "document", needle);

        await signIn(page);
        await openAgent(page);
        await ask(page, `find ${needle}`);

        // The visible timeline: what it thought, what it ran, and what it said.
        const tool = panel(page).getByTestId("agent-tool-step").first();
        await expect(tool).toBeVisible();
        await expect(tool).toHaveAttribute("data-tool", "search_containers");
        await expect(panel(page).getByTestId("chat-answer")).toBeVisible();

        // Expanding a tool step shows what the tool actually returned — the evidence for the answer.
        await tool.click();
        await expect(tool).toHaveAttribute("aria-expanded", "true");

        // A chat is a container: it is in the sidebar, in the `Chats` directory a panel-started chat
        // lands in, under the name of its first prompt.
        const chats = page.getByRole("treeitem", { name: "Chats" });
        await expect(chats).toBeVisible();
        await chats.locator("[data-slot=container-row]").first().click();
        await expect(page.getByRole("treeitem", { name: `find ${needle}` })).toBeVisible();

        // And the transcript comes back over HTTP rather than out of this tab's memory.
        await page.reload();
        await expect(panel(page).getByTestId("chat-answer")).toBeVisible({ timeout: 15_000 });
        await expect(panel(page).getByTestId("chat-message")).toHaveCount(2);
    });

    test("branches when a prompt is edited, and switches the whole conversation back", async ({ page }) => {
        await signIn(page);
        await openAgent(page);
        await ask(page, "echo first question");
        await ask(page, "echo second question");
        await expect(panel(page).getByTestId("chat-message")).toHaveCount(4);

        // Edit the first prompt. Same parent → a sibling, which is what the switcher walks.
        const firstPrompt = panel(page).locator('[data-role="user"]').first();
        await firstPrompt.hover();
        await firstPrompt.getByTestId("chat-edit").click();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type("echo a different first question");
        await page.keyboard.press("Enter");

        // The conversation is now the new branch: one turn, not three.
        await expect(panel(page).getByTestId("chat-message")).toHaveCount(2, { timeout: 30_000 });
        await expect(panel(page).getByTestId("chat-versions")).toContainText("2/2");

        // Nothing was destroyed. Stepping back restores the original prompt *and* what followed it.
        await panel(page).getByRole("button", { name: "Previous version" }).first().click();
        await expect(panel(page).getByTestId("chat-message")).toHaveCount(4);
        await expect(panel(page).getByTestId("chat-versions")).toContainText("1/2");
        await expect(panel(page).locator('[data-role="user"]').first()).toContainText("echo first question");
    });

    test("forks a conversation into a chat of its own", async ({ page }) => {
        await resetLayout(admin);
        await signIn(page);
        await openAgent(page);
        await ask(page, "echo the shared beginning");
        await ask(page, "echo only in the original");

        // Fork at the first answer: everything down to it is inherited, everything after is not.
        const firstAnswer = panel(page).locator('[data-role="agent"]').first();
        await firstAnswer.hover();
        await firstAnswer.getByTestId("chat-fork").click();

        // A fork is a container, so it opens as a tab like anything else, and says where it came from.
        const forked = page.getByTestId("layout-tab").filter({ hasText: "echo the shared beginning" });
        await expect(forked).toBeVisible({ timeout: 15_000 });
        const pane = page.getByTestId("layout-pane");
        await expect(pane.getByTestId("chat-fork-notice")).toBeVisible();
        await expect(pane.getByTestId("chat-message")).toHaveCount(2);

        // And the original is untouched, still open beside it in the panel.
        await expect(panel(page).getByTestId("chat-message")).toHaveCount(4);
    });

    test("opens and closes from its floating button, and is dragged wider by its edge", async ({ page }) => {
        await signIn(page);
        await page.getByTestId("shell-agent-button").click();
        await expect(page.getByTestId("shell-agent")).toBeVisible();

        const before = (await page.getByTestId("shell-agent").boundingBox())!.width;
        const handle = page.getByTestId("agent-resizer");
        const box = (await handle.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x - 150, box.y + box.height / 2, { steps: 12 });
        await page.mouse.up();

        const after = (await page.getByTestId("shell-agent").boundingBox())!.width;
        expect(after).toBeGreaterThan(before + 100);

        // The same button puts it away again — the agent’s button is a door, and doors close.
        await page.getByTestId("shell-agent-button").click();
        await expect(page.getByTestId("shell-agent")).toHaveCount(0);
    });
});
