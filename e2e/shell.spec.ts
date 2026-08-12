import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from "@playwright/test";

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

const adminEmail = process.env.SEED_ADMIN_EMAIL ?? "admin@note.local";
const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? "devadmin-password";
const serverUrl = process.env.SERVER_URL ?? "http://127.0.0.1:8080";

async function adminApi(): Promise<{ api: APIRequestContext; token: string; userId: string }> {
    const api = await playwrightRequest.newContext({ baseURL: serverUrl });
    const login = await api.post("/api/auth/login", { data: { email: adminEmail, password: adminPassword } });
    expect(login.ok(), "the seeded admin must be able to log in").toBeTruthy();
    const { accessToken } = (await login.json()) as { accessToken: string };
    const me = await api.get("/api/auth/me", { headers: { authorization: `Bearer ${accessToken}` } });
    const { id } = (await me.json()) as { id: string };
    return { api, token: accessToken, userId: id };
}

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

function tab(page: Page, title: string) {
    return page.getByTestId("layout-tab").filter({ hasText: title });
}

/** Creates a container under Home through the API, which is faster and less brittle than the menu. */
async function createContainer(
    api: APIRequestContext,
    token: string,
    type: string,
    title: string
): Promise<{ id: string; parentId: string }> {
    const headers = { authorization: `Bearer ${token}` };
    const roots = await api.get("/api/containers/roots", { headers });
    const home = ((await roots.json()) as { id: string }[])[0]!;
    const created = await api.post("/api/containers", { headers, data: { type, parentId: home.id, title } });
    expect(created.status()).toBe(201);
    return { id: ((await created.json()) as { id: string }).id, parentId: home.id };
}

/** Removes every view group this account has, so a test starts from a shell with nothing open. */
async function resetLayout(api: APIRequestContext, token: string): Promise<void> {
    const headers = { authorization: `Bearer ${token}` };
    const listed = await api.get("/api/view-groups", { headers });
    for (const group of (await listed.json()) as { id: string }[]) {
        await api.delete(`/api/view-groups/${group.id}`, { headers });
    }
}

/**
 * One API context for the whole file. Signing in is not free — it is argon2id on the server and a row
 * in `session` — and the point of these tests is the shell, not the login form.
 */
let admin: { api: APIRequestContext; token: string; userId: string };

test.beforeAll(async () => {
    admin = await adminApi();
});

test.afterAll(async () => {
    await admin.api.dispose();
});

test.describe("the shell", () => {
    test("keeps a layout across a reload, in a second pane", async ({ page }) => {
        const { api, token } = admin;
        await resetLayout(api, token);
        const first = `Layout A ${Date.now()}`;
        const second = `Layout B ${Date.now()}`;
        await createContainer(api, token, "document", first);
        await createContainer(api, token, "document", second);

        await signIn(page);
        await row(page, "Home").getByRole("button").first().click();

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
        const { api, token } = admin;
        await resetLayout(api, token);
        const first = `Alive A ${Date.now()}`;
        const second = `Alive B ${Date.now()}`;
        await createContainer(api, token, "document", first);
        await createContainer(api, token, "document", second);

        await signIn(page);
        await row(page, "Home").getByRole("button").first().click();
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

    test("opens a container dragged out of the sidebar, and splits on an edge", async ({ page }) => {
        const { api, token } = admin;
        await resetLayout(api, token);
        const first = `Dragged A ${Date.now()}`;
        const second = `Dragged B ${Date.now()}`;
        await createContainer(api, token, "document", first);
        await createContainer(api, token, "document", second);

        await signIn(page);
        await row(page, "Home").getByRole("button").first().click();
        await row(page, first).click();
        await expect(page.getByTestId("layout-tab")).toHaveCount(1);

        // Dropped on the middle of the pane: a second tab beside the first, in the same pane.
        const pane = page.getByTestId("layout-pane").first();
        await row(page, second).dragTo(pane, { targetPosition: { x: 400, y: 250 } });
        await expect(page.getByTestId("layout-tab")).toHaveCount(2);
        await expect(tab(page, second)).toBeVisible();

        // Dropped near an edge: a new pane, which is the only way to make one with a pointer.
        const box = (await pane.boundingBox())!;
        await row(page, first).dragTo(pane, { targetPosition: { x: box.width - 12, y: box.height / 2 } });
        await expect(page.getByTestId("layout-pane")).toHaveCount(2);
    });

    test("closing the last tab closes the view group", async ({ page }) => {
        const { api, token } = admin;
        await resetLayout(api, token);
        const title = `Only tab ${Date.now()}`;
        await createContainer(api, token, "document", title);

        await signIn(page);
        await row(page, "Home").getByRole("button").first().click();
        await row(page, title).click();
        await expect(tab(page, title)).toBeVisible();

        await tab(page, title).getByTestId("layout-tab-close").click();

        // §6.1: "a view group closes automatically when its last tab closes". The shell is left with
        // one empty group rather than none — there is always somewhere for the next container to go.
        await expect(page.getByTestId("layout-tab")).toHaveCount(0);
        await expect(page.getByTestId("rail-view-group")).toHaveCount(1);
    });

    test("gives a plugin's editor its own keys but never the shell's", async ({ page }) => {
        const { api, token } = admin;
        await resetLayout(api, token);
        const title = `Shortcut ${Date.now()}`;
        await createContainer(api, token, "document", title);

        await signIn(page);
        await row(page, "Home").getByRole("button").first().click();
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

    test("opens the agent on a double-tap of Shift", async ({ page }) => {
        await signIn(page);

        await page.keyboard.press("Shift");
        await page.keyboard.press("Shift");

        // Milestone 6 renders the agent; what Milestone 5 owes is that the shell captures the tap
        // globally and says so. The toast is the shell's own honesty about which milestone this is.
        await expect(page.getByText(/agent/i).first()).toBeVisible({ timeout: 5_000 });
    });

    test("delivers a plugin service's notification to the badge in under a second", async ({ page }) => {
        const { api, token, userId } = admin;
        const headers = { authorization: `Bearer ${token}` };
        await resetLayout(api, token);

        // A real service token for a real installed plugin, and a container of a type that plugin
        // owns — which is the whole of what the platform checks before it will let one account's
        // software address another account's attention (§9).
        const issued = await api.post("/api/plugins/dev.note.document/token", { headers });
        expect(issued.status()).toBe(201);
        const serviceToken = ((await issued.json()) as { token: string }).token;
        const target = await createContainer(api, token, "document", `Notified ${Date.now()}`);

        await signIn(page);
        await expect(page.getByTestId("rail-notifications")).toBeVisible();

        const title = `Service notice ${Date.now()}`;
        const emitted = await api.post("/api/notifications", {
            headers: { authorization: `Bearer ${serviceToken}` },
            data: { userId, containerId: target.id, kind: "e2e.notice", title, body: "Pushed over the socket" }
        });
        expect(emitted.status(), "the service may notify a user who can read its container").toBe(201);

        // The stopwatch. Nothing polls: the badge is painted by a `notify` frame on the socket that is
        // already open, so a second is a generous bound rather than a tight one.
        await expect(page.getByTestId("rail-unread-badge")).toBeVisible({ timeout: 1000 });

        await page.getByTestId("rail-notifications").click();
        const notice = page.getByTestId("notification-row").filter({ hasText: title });
        await expect(notice).toBeVisible();
        await expect(notice).toHaveAttribute("data-unread", "true");

        await page.getByTestId("notification-mark-all").click();
        await expect(page.getByTestId("rail-unread-badge")).toHaveCount(0);

        // Emitting the same thing again with a dedup key must not grow the list, which is the half of
        // §9 that keeps a five-minute mail poll from becoming a hundred lines by lunchtime. The text
        // is stamped per run: this account's inbox survives between runs, and an assertion that
        // counted rows called "Repeated" would count the previous run's too.
        const repeated = `Repeated ${Date.now()}`;
        for (const suffix of ["once", "twice"]) {
            const response = await api.post("/api/notifications", {
                headers: { authorization: `Bearer ${serviceToken}` },
                data: {
                    userId,
                    containerId: target.id,
                    kind: "e2e.repeat",
                    title: `${repeated} ${suffix}`,
                    dedupeKey: `${target.id}:e2e`
                }
            });
            expect(response.status()).toBe(201);
        }
        await expect(page.getByTestId("notification-row").filter({ hasText: repeated })).toHaveCount(1);
        await expect(page.getByTestId("notification-row").filter({ hasText: `${repeated} twice` })).toBeVisible();
    });
});
