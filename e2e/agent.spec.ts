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

/**
 * The agent's tab, as opposed to any other chat open in a pane — the fork test has both.
 *
 * `data-kind` is the layout's own word for "this tab is the agent" (`layout.kind === "chat"`), which
 * is what tells the conversation you opened from the corner button apart from one that merely happens
 * to be a chat container in a tab.
 */
function panel(page: Page) {
    return page.locator("[data-testid=layout-instance][data-kind=chat]");
}

/** Opens the agent on a chat of this test's own, so no run inherits the last one's conversation. */
async function openAgent(page: Page): Promise<void> {
    await page.getByTestId("shell-agent-button").click();
    await expect(panel(page)).toBeVisible();
    await panel(page).getByTestId("agent-new").click();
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
        // The fork is the tab in front now, and the agent's is the one behind it.
        const opened = page.locator("[data-testid=layout-instance][data-visible]:not([data-kind=chat])");
        await expect(opened.getByTestId("chat-fork-notice")).toBeVisible();
        await expect(opened.getByTestId("chat-message")).toHaveCount(2);

        // And the original is untouched, still open beside it in the agent's own tab.
        await expect(panel(page).getByTestId("chat-message")).toHaveCount(4);
    });

    /**
     * The agent is a tab and nothing else (§8.1): it opens like one, is named like one, is closed like
     * one, and pressing the button again brings it back rather than making a second of it.
     */
    test("opens as a tab from its floating button, and closes like any other tab", async ({ page }) => {
        await resetLayout(admin);
        await signIn(page);

        // A fresh view group is the start page and nothing else: no tabs, and no strip above them
        // (§6.3). The agent's button is one of the two things that can make the first tab.
        await expect(page.getByTestId("start-page")).toBeVisible();
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);

        await page.getByTestId("shell-agent-button").click();
        const tab = page.getByTestId("layout-tab").filter({ hasText: "New chat" });
        await expect(tab).toHaveCount(1);
        await expect(panel(page).getByTestId("agent-composer")).toBeFocused();

        // Asking again is "put the cursor in the box", not "give me a second agent". Somewhere else
        // first, so that the button has to find the tab rather than already being on it.
        await page.getByTestId("layout-tab-new").click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await page.getByTestId("shell-agent-button").click();
        await expect(tab).toHaveCount(1);
        await expect(panel(page).getByTestId("agent-composer")).toBeFocused();

        await tab.getByTestId("layout-tab-close").click();
        await expect(tab).toHaveCount(0);
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
    });
});
