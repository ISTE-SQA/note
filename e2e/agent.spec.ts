import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    expandRow,
    privateRootId,
    resetLayout,
    revealRow,
    testsRoot,
    testsRootId,
    type Admin
} from "./fixtures.js";

/**
 * Milestone 6's acceptance criterion, as far as a browser can see it: *a question reaches the agent,
 * the agent uses a tool, and the answer and its tool calls end up in a transcript that survives.*
 *
 * The model is the mock provider, which always searches once before answering. That is deliberate:
 * what is being tested is the wiring — the WS channel, the streaming, the tool round, the tree, the
 * persistence — and a real model would make every assertion here a coin flip while testing none of it.
 *
 * `playwright.config.ts` starts the server with `LLM_PROVIDER=mock` for exactly that reason, but
 * `reuseExistingServer` means the run may instead be attached to a stack somebody already had up, and
 * a development stack is usually pointed at a real model. So this file **asks** which provider is
 * running and skips itself if it is not the mock: a suite that fails because a GPU somewhere is busy
 * is reporting on the weather, and none of these assertions were ever about a model's answers.
 *
 * The tree is the part worth the most care, because it is what a chat UI is usually missing: editing a
 * prompt must *branch* rather than overwrite, the switcher must bring a whole conversation back, and a
 * fork must be a container of its own.
 */
async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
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
    await page.getByTestId("corner-agent").click();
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
/**
 * The composer is the document editor (§8.1), not a text field, so it is typed into rather than
 * filled: CodeMirror's editable is a contenteditable inside the host that carries the test id.
 */
function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

function composer(page: Page) {
    return panel(page).getByTestId("agent-composer").locator(".cm-content");
}

async function ask(page: Page, text: string): Promise<void> {
    const messages = panel(page).getByTestId("chat-message");
    const before = await messages.count();
    await composer(page).click();
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
    // Both halves matter: the prompt and its answer are two messages, and the answer is only settled
    // once the stop button is gone. Waiting on the send button alone would return before the turn had
    // even started, and the next prompt would be typed into a composer that is about to be disabled.
    await expect(messages).toHaveCount(before + 2, { timeout: 30_000 });
    await expect(panel(page).getByTestId("agent-stop")).toHaveCount(0, { timeout: 30_000 });
}

let admin: Admin;
let fixtureParent: string;
let provider: string;

/**
 * Which provider the server under test is actually running.
 *
 * Anything other than a plain answer counts as "not the mock", including the request itself failing:
 * `/api/agent/models` asks the provider for its model list, so a gateway that is down or slow answers
 * this question by not answering it, and that is the same news.
 */
async function providerName(): Promise<string> {
    try {
        const response = await admin.api.get("/api/agent/models", {
            headers: { authorization: `Bearer ${admin.token}` },
            timeout: 10_000
        });
        if (!response.ok()) {
            return `unavailable (${response.status()})`;
        }
        return ((await response.json()) as { provider: string }).provider;
    } catch (error) {
        return `unavailable (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
    }
}

test.beforeAll(async () => {
    admin = await adminApi();
    fixtureParent = await testsRootId(admin);
    provider = await providerName();
});

test.afterAll(async () => {
    await admin.api.dispose();
});

test.beforeEach(() => {
    test.skip(
        provider !== "mock",
        `the agent specs describe the mock provider; this server runs "${provider}". Start it with LLM_PROVIDER=mock.`
    );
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

        // What it said on the way, in the place it said it (ADR 0095). The mock narrates before its
        // search precisely so that this path is reachable from here: a round that ends in a tool call
        // has not answered, so its text is a row above the call and not a paragraph under the reply.
        await expect(panel(page).getByTestId("agent-said")).toContainText("Let me look for that first");
        await expect(panel(page).getByTestId("chat-answer")).not.toContainText("Let me look for that first");

        // Expanding a tool step shows what the tool actually returned — the evidence for the answer.
        await tool.click();
        await expect(tool).toHaveAttribute("aria-expanded", "true");

        // A chat is a container: it is in the sidebar, in the `Chats` directory a panel-started chat
        // lands in, under the name of its first prompt.
        await expandRow(page, "Chats");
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
        // And that turn has *finished*, which `ask` waits for and this had not: the prompt and its
        // answer are on screen a moment before the answer settles, and a version switched while a
        // turn is still running is a switch the arriving answer re-renders over. On an idle machine
        // the mock provider closes that window before anybody could click into it.
        await expect(panel(page).getByTestId("agent-stop")).toHaveCount(0, { timeout: 30_000 });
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

        /**
         * A fork is a container, so it opens as a tab like anything else, and says where it came from.
         *
         * **The tab in front, by name.** A fork inherits its parent's title — both of these chats are
         * called "echo the shared beginning", which is the whole reason the "forked from" notice below
         * exists — and the agent's conversation moves into this group as the tab behind it. So a
         * locator that filters the tabs by that text matches two elements and violates strict mode.
         * It used to pass by racing: the second tab's title arrives over the socket a moment later,
         * and the assertion usually got there first. About one full e2e run in eight, it did not.
         */
        const forked = page.locator("[data-testid=layout-tab][data-active=true]");
        await expect(forked).toContainText("echo the shared beginning", { timeout: 15_000 });
        // And the agent's own conversation is the tab behind it.
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        const opened = page.locator("[data-testid=layout-instance][data-visible]:not([data-kind=chat])");
        await expect(opened.getByTestId("chat-fork-notice")).toBeVisible();
        await expect(opened.getByTestId("chat-message")).toHaveCount(2);

        // And the original is untouched, still open beside it in the agent's own tab.
        await expect(panel(page).getByTestId("chat-message")).toHaveCount(4);
    });

    /**
     * Where a new conversation lands: **a column of its own on the right**, beside what is already
     * open rather than on top of it, and a tab in the pane that is there when the window is too narrow
     * for two. The tab is the fallback, not the default — a question about the thing you are reading
     * is worth very little if asking it hides what you were reading.
     */
    test("opens a column of its own beside what is open, and a tab when there is no room", async ({ page }) => {
        await resetLayout(admin);
        const document = await createContainer(admin, fixtureParent, "document", `Beside the agent ${Date.now()}`);

        await signIn(page);
        await page.goto(`/c/${document}`);
        await expect(page.getByTestId("layout-pane")).toHaveCount(1);

        await page.getByTestId("corner-agent").click();

        // Two panes now, the agent in the right-hand one, and the document still in the left.
        const panes = page.getByTestId("layout-pane");
        await expect(panes).toHaveCount(2);
        await expect(panes.nth(1).locator("[data-testid=layout-instance][data-kind=chat]")).toBeVisible();
        await expect(panes.nth(0).getByTestId("layout-tab")).toHaveCount(1);
        await expect(panes.nth(1).getByTestId("agent-composer").locator(".cm-content")).toBeFocused();

        // The button is a door, and it floats over exactly the corner the composer's send button is
        // in. With the agent on screen it gets out of the way — which is a thing a click can prove:
        // the send button has to be reachable.
        await expect(page.getByTestId("corner-agent")).toHaveCount(0);
        await panes.nth(1).getByTestId("agent-composer").locator(".cm-content").click();
        await page.keyboard.type("echo beside");
        await expect(panes.nth(1).getByTestId("agent-send")).toBeEnabled();
        await panes.nth(1).getByTestId("agent-send").click();

        // Closing the column leaves the layout exactly as it was: one pane, one document.
        await panes.nth(1).getByTestId("layout-tab").getByTestId("layout-tab-close").click();
        await expect(page.getByTestId("layout-pane")).toHaveCount(1);

        // Narrow enough that a second column would leave two unreadable ones, and it is a tab again.
        await page.setViewportSize({ width: 860, height: 720 });
        await page.getByTestId("corner-agent").click();
        await expect(page.getByTestId("layout-pane")).toHaveCount(1);
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await expect(panel(page)).toBeVisible();
    });

    /**
     * The agent is a tab and nothing else (§8.1): it opens like one, is named like one, is closed like
     * one, and pressing the button again brings it back rather than making a second of it.
     */
    /**
     * A container dropped into a prompt is a **reference**, always (ADR 0012) — never an embed, and
     * never a move. A message is a record of what was said; an embed in one would say something
     * different the next time it was read.
     */
    test("references a container dropped into a prompt, and never embeds it", async ({ page }) => {
        const target = `Dropped ${Date.now()}`;
        await createContainer(admin, fixtureParent, "document", target);

        await signIn(page);
        await openAgent(page);

        // The fixture directory has to be open for its rows to be draggable.
        await expandRow(page, testsRoot);
        await expect(row(page, target)).toBeVisible();

        await row(page, target).dragTo(composer(page));

        // A badge naming it — not a rendered copy of the document. Scoped to the panel rather than to
        // the composer: the badge is mounted in a shadow root of its own, and a locator chained from
        // the composer's host does not reach through it.
        const badge = panel(page).getByTestId("note-reference").first();
        await expect(badge).toBeVisible({ timeout: 15_000 });
        await expect(badge).toContainText(target);
        // Exactly one. The page is a drop target for this too, and the composer is inside the page,
        // so a drop that both of them take files the same container twice — which looks almost right
        // and then eats the next click, because it lands on the second badge.
        await expect(panel(page).getByTestId("note-reference")).toHaveCount(1);
        await expect(panel(page).locator(".cm-note-embed-block")).toHaveCount(0);
        await page.screenshot({
            path: "/home/devbox/.vmdev/tmp/claude-1000/-home-devbox-workspace/32d746d4-ead8-4f82-a8cb-2a7cb9f47161/scratchpad/shots/20-composer.png"
        });

        // And it survives being sent: a prompt is rendered by the same renderer as an answer (§8.1),
        // so the reference comes out of the transcript as the badge rather than as `!embed[019ff…]`
        // in the middle of the sentence.
        await composer(page).click();
        await page.keyboard.type(" echo what is this");
        await page.keyboard.press("Enter");
        await expect(panel(page).getByTestId("chat-message").first()).toBeVisible({ timeout: 30_000 });
        // The transcript renders a reference as the agent's own chip — the same one an answer uses
        // when the agent refers to a container, which is the point of both halves sharing a renderer.
        const sent = panel(page).getByTestId("agent-embed").first();
        await expect(sent).toBeVisible({ timeout: 30_000 });
        await expect(sent).toContainText(target);
        await expect(panel(page).getByTestId("chat-message").first()).not.toContainText("!embed[");
        await page.screenshot({
            path: "/home/devbox/.vmdev/tmp/claude-1000/-home-devbox-workspace/32d746d4-ead8-4f82-a8cb-2a7cb9f47161/scratchpad/shots/21-sent.png"
        });
    });

    /**
     * The promise, before the mouse comes up: a caret in the box, at the point the reference will go.
     *
     * Asserted **mid-drag**, because that is the only moment the bug was ever visible. CodeMirror's
     * `dropCursor` asks the precise `posAtCoords`, which answers `null` for a point on a line with no
     * text under it — every point in an *empty* composer, which is what somebody dragging a container
     * in to ask about it is looking at. So the caret appeared on the four pixels of padding above the
     * line, on the way in, and went out again the moment the pointer was inside the field. Reported
     * on 2026-08-29; `drop-caret.ts` asks the imprecise form, the same one the drop inserts at.
     *
     * `page.mouse` rather than `dragTo`, which cannot be stopped halfway.
     */
    test("says where a dropped container will land while it is still in the air", async ({ page }) => {
        const target = `Pointed at ${Date.now()}`;
        await createContainer(admin, fixtureParent, "document", target);

        await signIn(page);
        await openAgent(page);
        await expandRow(page, testsRoot);
        await expect(row(page, target)).toBeVisible();

        const box = await composer(page).boundingBox();
        if (!box) {
            throw new Error("the composer has no box");
        }
        const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        await row(page, target).hover();
        await page.mouse.down();
        // One long move to start the drag, then a short one inside the box: the caret is drawn from
        // the second, and the empty line under it is what used to answer "nowhere".
        await page.mouse.move(middle.x, middle.y, { steps: 12 });
        await page.mouse.move(middle.x + 4, middle.y);
        await expect(panel(page).locator(".cm-dropCursor")).toBeVisible();

        // And letting go leaves the reference, in this conversation of this test's own.
        await page.mouse.up();
        await expect(panel(page).getByTestId("note-reference")).toHaveCount(1);
        await expect(panel(page).locator(".cm-dropCursor")).toHaveCount(0);
    });

    /**
     * ADR 0035's whole point, from the outside: a call that would change something stops, a person is
     * asked, and what they answer is what happens. The question is drawn in the conversation now
     * (ADR 0091), which changes where it is looked for and nothing about what it does.
     *
     * Both answers are exercised in one test rather than two, because the *second* half is the one
     * that is easy to get wrong — a surface that refuses correctly but leaves the turn hung, or one
     * whose "no" is recorded after the primitive has already closed it and answered "yes" (which is
     * exactly what `ConfirmDialog.vue` cost a day to find).
     */
    test("asks before it changes anything, and does what it is told", async ({ page }) => {
        test.skip(provider !== "mock", `the server is running ${provider}, not the mock provider`);
        await resetLayout(admin);
        await signIn(page);
        await openAgent(page);

        const refused = `Refused ${Date.now()}`;
        await composer(page).click();
        await page.keyboard.type(`create ${refused}`);
        await page.keyboard.press("Enter");

        // The question names the container, not the operation. "Run create_container" is not a
        // question anybody can answer. Since ADR 0091 it is a row on the turn's own rail rather than
        // a dialog over the application — same test id, and it is found inside the plugin's shadow
        // root because Playwright's selectors pierce an open one.
        const dialog = panel(page).getByTestId("agent-approval");
        await expect(dialog).toBeVisible({ timeout: 30_000 });
        await expect(dialog).toContainText(refused);
        // Creating is a `write`, and `write` is the one class where this is offered at all.
        await expect(panel(page).getByTestId("agent-approval-always")).toBeVisible();

        await panel(page).getByTestId("agent-approval-reject").click();
        await expect(dialog).toHaveCount(0);
        // The turn *settles* after a refusal rather than hanging or failing: a declined call is an
        // outcome the model reads and carries on from.
        await expect(panel(page).getByTestId("agent-stop")).toHaveCount(0, { timeout: 30_000 });
        await expect(panel(page).getByTestId("agent-tool-step").last()).toContainText("declined");

        const made = `Approved ${Date.now()}`;
        await composer(page).click();
        await page.keyboard.type(`create ${made}`);
        await page.keyboard.press("Enter");
        await expect(dialog).toBeVisible({ timeout: 30_000 });
        await panel(page).getByTestId("agent-approval-approve").click();
        await expect(dialog).toHaveCount(0);
        await expect(panel(page).getByTestId("agent-stop")).toHaveCount(0, { timeout: 30_000 });

        // And the thing that was approved actually happened, which is the assertion the dialog itself
        // cannot make: the sidebar is a different view of the same tree.
        await expect(page.getByRole("treeitem", { name: made, exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole("treeitem", { name: refused, exact: true })).toHaveCount(0);

        /*
         * And it is *named* in the answer the way the prompt asks a model to name what it made: a
         * chip in the sentence, not the container itself.
         *
         * The reference arrives in pieces, because `mock.ts` streams a long word the way a model
         * does — so for a moment the answer holds `!embed[019ff…]`, which is a complete embed with
         * no options and therefore means the whole container, full width. That drawing used to stay
         * on screen until the page was reloaded, at which point the same text rendered as the chip:
         * one answer with two renderings, which is what this asserts is gone.
         */
        const named = panel(page).getByTestId("agent-embed").last();
        await expect(named).toBeVisible({ timeout: 30_000 });
        await expect(named).toContainText(made);
        await expect(panel(page).locator('.note-embed[data-note-mode="embed"]')).toHaveCount(0);
        await expect(panel(page).getByTestId("chat-message").last()).not.toContainText("!embed[");

        /*
         * And it is taken away again.
         *
         * The mock's `create` puts the container in the account's **root** — it reads the root id out
         * of the system message and has nowhere else to learn one — so this is the only spec that
         * leaves anything outside `Tests`, which `globalSetup` empties. One directory per run does
         * not sound like much; sixty of them is a top level the tree specs measure their drags
         * against, and that is how four of them came to fail for a reason that had nothing to do with
         * dragging.
         */
        const home = await privateRootId(admin);
        const listed = await admin.api.get(`/api/containers/${home}/children?limit=200`, {
            headers: { authorization: `Bearer ${admin.token}` }
        });
        const children = ((await listed.json()) as { items: { id: string; title: string }[] }).items;
        for (const child of children.filter((item) => item.title === made)) {
            await admin.api.delete(`/api/containers/${child.id}`, {
                headers: { authorization: `Bearer ${admin.token}` }
            });
        }
    });

    /**
     * ADR 0051: a message is a **document**, so everything a document does works on one.
     *
     * The three assertions are the three halves of the ask — both sides of the turn under the
     * conversation in the tree, something ordinary to open, and a drag that files it beside the work
     * it is about. The drag is the one worth spelling out: these are documents, so dropping one on a
     * folder *moves* it there like any other page, and nothing in the shell knows it came from a chat.
     */
    test("writes both sides of a turn into documents, and files one like any other page", async ({ page }) => {
        await resetLayout(admin);
        await signIn(page);
        await openAgent(page);

        const stamp = Date.now();
        const prompt = `echo ## Answer ${stamp}`;
        await ask(page, prompt);

        // Under the conversation: the question, then the answer, named by what is in each.
        await expandRow(page, "Chats");
        await expandRow(page, prompt);
        await expect(page.getByRole("treeitem", { name: prompt, exact: true })).toHaveCount(2, { timeout: 15_000 });
        const answer = page.getByRole("treeitem", { name: `Answer ${stamp}`, exact: true });
        await expect(answer).toBeVisible({ timeout: 15_000 });

        // Opened, it is an ordinary document holding what was said — the editor, not a viewer of ours.
        await answer.locator("[data-slot=container-row]").first().click();
        const editor = page.locator("[data-testid=layout-instance][data-visible] .cm-content");
        await expect(editor).toBeVisible({ timeout: 15_000 });
        await expect(editor).toContainText(`Answer ${stamp}`);

        // And filed elsewhere it is where it was put: a move, because a document goes anywhere. Checked
        // against the tree itself rather than against the sidebar, which shows the row in its new
        // place only once that level has been opened.
        // Revealed first: finding the answer's row scrolled the tree, and a row scrolled out of the
        // virtual window is not in the DOM to be dropped on. See `shell.spec.ts`.
        await revealRow(page, testsRoot);
        await row(page, `Answer ${stamp}`).dragTo(row(page, testsRoot));
        await expect
            .poll(
                async () => {
                    const listed = await admin.api.get(`/api/containers/${fixtureParent}/children?limit=200`, {
                        headers: { authorization: `Bearer ${admin.token}` }
                    });
                    const items = ((await listed.json()) as { items: { title: string }[] }).items;
                    return items.map((item) => item.title);
                },
                { timeout: 15_000 }
            )
            .toContain(`Answer ${stamp}`);
    });

    /**
     * A markdown table in a message becomes a **table container**, because a message is a document and
     * a table is a container in one (ADR 0001, ADR 0051).
     *
     * Driven through a *prompt* rather than an answer, which is the same code path and the only half a
     * test can dictate the exact text of: the mock provider echoes words, not layout. What is being
     * checked is that pipes stop being pipes — a real container under the message, and a grid in the
     * conversation instead of a paragraph of `|`.
     */
    test("imports a markdown table in a message into a table container", async ({ page }) => {
        await resetLayout(admin);
        await signIn(page);
        await openAgent(page);

        const stamp = `Fruit ${Date.now()}`;
        await composer(page).click();
        // Shift+Enter for the line breaks: Enter sends (§8.1), and a table is three lines.
        await page.keyboard.type(`| ${stamp} | Colour |`);
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.type("| --- | --- |");
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.type("| Apple | Red |");
        await page.keyboard.press("Enter");
        await expect(panel(page).getByTestId("agent-stop")).toHaveCount(0, { timeout: 30_000 });

        // The conversation draws the container rather than the syntax. This is the whole assertion:
        // nothing in the product renders pipe syntax any more (`dialect.ts`), so a grid on screen can
        // only be a real `table` container, mounted where the message's document embeds it.
        const grid = panel(page).locator('[data-role="user"] table').first();
        await expect(grid).toBeVisible({ timeout: 30_000 });
        // Its cells are the table plugin's own editors inside a shadow root, so the assertion is the
        // grid's shape rather than its text: three rows, the header among them.
        await expect(grid.locator("tr")).toHaveCount(2, { timeout: 15_000 });
        // And the syntax is gone from the message, which is the half that was broken.
        await expect(panel(page).locator('[data-role="user"]').first()).not.toContainText("| --- |");
    });

    /**
     * **The end of a turn does not take the caret from wherever the person put it.**
     *
     * The composer takes focus back when a turn ends, because the next thing is usually a follow-up.
     * It did that unconditionally, so somebody who had moved on — into the page the assistant just
     * edited, say — had their next keystrokes land in the chat the moment the answer finished. Found as
     * the assistant undo test failing one run in five, when its second Ctrl-Z undid the composer
     * instead of the page. Reported by measurement, 2026-09-21.
     *
     * The click has to land while the turn is still running, or nothing here is being tested, so the
     * stop button is asserted on either side of it.
     */
    test("leaves the caret where the person put it when a turn ends", async ({ page }) => {
        const title = `Caret stays ${Date.now()}`;
        const id = await createContainer(admin, fixtureParent, "document", title);
        await resetLayout(admin);
        await signIn(page);
        await page.goto(`/c/${id}`);
        await expect(page.locator(".cm-content").first()).toBeVisible({ timeout: 20_000 });
        await openAgent(page);
        const document = page
            .locator("[data-testid=layout-instance][data-visible]:not([data-kind=chat]) .cm-content")
            .first();
        await expect(document).toBeVisible({ timeout: 20_000 });

        /*
         * A turn that cannot end until it is let go of: `append` is the mock's one edit, and an edit
         * asks first (ADR 0035). A prompt that merely takes a moment was tried and was a race — the
         * mock sometimes answered before the click below had landed, and a test that passes because
         * the turn was already over has proved nothing.
         */
        await composer(page).click();
        await page.keyboard.type(`append ${id} Written while the person was elsewhere.`);
        await page.keyboard.press("Enter");
        const approve = panel(page).getByTestId("agent-approval-approve");
        await expect(approve).toBeVisible({ timeout: 30_000 });

        // The person moves on while it waits, and the approval is given without taking focus back:
        // a dispatched click runs the button's handler and moves nothing.
        await document.click();
        await approve.dispatchEvent("click");
        await expect(document).toContainText("Written while the person was elsewhere.", { timeout: 30_000 });
        await expect(panel(page).getByTestId("agent-stop")).toHaveCount(0, { timeout: 30_000 });

        const typed = `typed after the answer ${Date.now()}`;
        await page.keyboard.type(typed);
        await expect(document).toContainText(typed);
        await expect(composer(page)).not.toContainText(typed);
    });

    test("opens as a tab from its floating button, and closes like any other tab", async ({ page }) => {
        await resetLayout(admin);
        await signIn(page);

        // A fresh view group is the start page and nothing else: no tabs, and no strip above them
        // (§6.3). The agent's button is one of the two things that can make the first tab.
        await expect(page.getByTestId("start-page")).toBeVisible();
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);

        await page.getByTestId("corner-agent").click();
        const tab = page.getByTestId("layout-tab").filter({ hasText: "New chat" });
        await expect(tab).toHaveCount(1);
        await expect(composer(page)).toBeFocused();

        // Asking again is "put the cursor in the box", not "give me a second agent". Somewhere else
        // first, so that the button has to find the tab rather than already being on it.
        await page.getByTestId("layout-tab-new").click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await page.getByTestId("corner-agent").click();
        await expect(tab).toHaveCount(1);
        await expect(composer(page)).toBeFocused();

        await tab.getByTestId("layout-tab-close").click();
        await expect(tab).toHaveCount(0);
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);
    });
});
