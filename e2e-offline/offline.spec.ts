import { expect, test, type Page } from "@playwright/test";
import { revealRow } from "../e2e/fixtures.js";
import { adminEmail, adminPassword, bridgeScript, serverUrl, startHarness, type Harness } from "./harness.js";

/**
 * Making, naming and reading containers with no server, in the real shell (ADR 0042).
 *
 * Everything here goes through the client bundle `npm run dev` is serving, over the desktop app's own
 * `LocalOrigin`. That is the whole point: the unit suites drive the origin with `fetch`, and a copy
 * that answers `fetch` is not the same thing as a copy the product can read. See `harness.ts`.
 */

let harness: Harness;

test.beforeAll(async () => {
    // A whole first copy of the plugins' code is minutes on a busy machine, and it is this hook's
    // to pay rather than whichever spec happens to run first in a fresh worker.
    test.setTimeout(240_000);
    harness = await startHarness();
    await harness.copyPlugins();
});

test.afterAll(async () => {
    await harness?.stop();
});

const row = (page: Page, title: string) =>
    page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();

/**
 * Scrolls the sidebar until a row is in the DOM, and only then hands it back.
 *
 * **The tree is a virtual list.** `SidebarRows` mounts `viewport / row + 12` rows and no more, so a
 * row's absence says where the tree is scrolled and nothing about the tree. A fixture root here is a
 * child of Home — the busiest level in the instance — and it is created last, so it sorts last: on a
 * development instance carrying thirty other things in Home it is simply below the fold, and every
 * spec that starts by clicking its chevron times out against a row that exists, is listed, is in the
 * copy, and is not rendered. Nothing about that failure looks like what it is.
 *
 * `removeFixture` already deals with the copy's half of this (see there). This is the server's half,
 * which no amount of cleaning up after ourselves can fix: what is in Home belongs to whoever is using
 * the instance. `revealRow` is the browser suite's own sweep, and it is the same problem.
 */
async function reveal(page: Page, title: string): Promise<void> {
    /*
     * **Swept until it is there, not swept once.**
     *
     * `revealRow` looks through the tree as it stands and gives up if the row is not in it. That is
     * right in the browser suite, where a fixture is on screen before anybody looks for it, and wrong
     * here: a row this suite has just made on the server arrives over the socket, so it can appear
     * *after* the sweep — and the caller's generous assertion timeout then waits beside a viewport
     * that nothing is going to scroll again.
     */
    const deadline = Date.now() + 20_000;
    do {
        await revealRow(page, title);
        if ((await page.getByRole("treeitem", { name: title, exact: true }).count()) > 0) {
            break;
        }
        await page.waitForTimeout(250);
    } while (Date.now() < deadline);
    /*
     * **And into view, which is not the same as into the DOM.**
     *
     * `revealRow` stops the moment the row exists, and a virtual list mounts a dozen rows past the
     * edge of its window on purpose — so the row it found is often mounted and below the fold, where
     * `toBeVisible()` is false. Clicking hid this: Playwright scrolls before a click, so every
     * assertion that happened to be a click passed and every one that was a visibility check did not.
     */
    const item = page.getByRole("treeitem", { name: title, exact: true }).first();
    if ((await item.count()) > 0) {
        await item.scrollIntoViewIfNeeded().catch(() => undefined);
    }
}

/**
 * Opens a level, and leaves it open when it already is.
 *
 * **Idempotent on purpose**, which is the browser suite's own hard-won rule (`e2e/fixtures.ts`) and
 * became this suite's the day the shell started drawing every level from its own copy. The sidebar
 * follows the tab in front, so after a reload a fixture directory holding what the restored layout is
 * showing is *already* expanded — and a test that clicks the chevron regardless closes it and then
 * waits for a row it has just hidden. Offline that used to be safe by accident: the level could not
 * be listed with no server, so nothing had expanded it.
 */
async function expand(page: Page, title: string): Promise<void> {
    await reveal(page, title);
    const item = page.getByRole("treeitem", { name: title, exact: true }).first();
    await expect(item).toBeVisible({ timeout: 15_000 });
    if ((await item.getAttribute("aria-expanded")) !== "true") {
        await item.locator("[data-slot=container-row]").first().getByRole("button").first().click();
        await expect(item).toHaveAttribute("aria-expanded", "true");
    }
}

/**
 * Signs in through the window, which is what fills the session the origin holds.
 *
 * Idempotent, because **the session is the origin's and not the browser's**. Each test gets a fresh
 * context and therefore fresh cookies, but the refresh token lives in this process, so the second
 * test to run arrives at a shell that has already let itself in and there is no form to fill. That is
 * the desktop app's actual behaviour — a session survives the window — so the helper waits for
 * whichever of the two appears rather than insisting on the sign-in screen.
 */
async function signIn(page: Page): Promise<void> {
    // What the preload's `server()` answers in the real app, wired to the real gateway. Without it
    // the stub answers `null`, which the shell reads as "this app cannot say" — the browser case.
    await page.exposeFunction("__gatewayOnline", () => harness.gateway.online);
    // Before anything loads: the real bridge is a non-configurable property the preload defines, and
    // the shell reads it on mount. See `bridgeScript`.
    await page.addInitScript(bridgeScript);
    await page.goto(harness.running.url);
    const email = page.getByLabel("Email");
    const tree = page.getByTestId("container-tree");
    await expect(email.or(tree).first()).toBeVisible({ timeout: 30_000 });
    if (await email.isVisible().catch(() => false)) {
        await email.fill(adminEmail);
        await page.getByLabel("Password").fill(adminPassword);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await expect(tree).toBeVisible({ timeout: 30_000 });
}

/**
 * The row the fixtures go under, made through the API so the test starts from a known place.
 *
 * It is given a child, for a reason the tree makes plain: **an empty level draws no chevron**, so
 * there would be nothing to expand and therefore nothing to put that level into the copy. One
 * document inside it is also the more honest starting point — a person goes offline with a folder
 * they have already looked in.
 */
async function makeFixtureRoot(): Promise<{ id: string; title: string; child: string; token: string }> {
    const login = await fetch(`${serverUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: adminEmail, password: adminPassword })
    });
    const { accessToken } = (await login.json()) as { accessToken: string };
    const roots = await fetch(`${serverUrl}/api/containers/roots`, {
        headers: { authorization: `Bearer ${accessToken}` }
    });
    const home = ((await roots.json()) as { id: string }[])[0]!.id;
    const title = `Offline e2e ${Date.now()}`;
    const made = await fetch(`${serverUrl}/api/containers`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ type: "directory", parentId: home, title })
    });
    const id = ((await made.json()) as { id: string }).id;
    const child = `Already here ${Date.now()}`;
    await fetch(`${serverUrl}/api/containers`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ type: "document", parentId: id, title: child })
    });
    return { id, title, child, token: accessToken };
}

/**
 * Opens the fixture level while there is still a server, which is what puts it in the copy — the same
 * thing a person does before getting on a train. Waits for the child, so the listing has certainly
 * landed before anything goes offline.
 */
async function expandOnline(page: Page, fixture: { title: string; child: string }): Promise<void> {
    await expand(page, fixture.title);
    await expect(row(page, fixture.child)).toBeVisible({ timeout: 15_000 });
}

async function removeFixture(id: string, token: string): Promise<void> {
    // No content-type: there is no body, and Fastify refuses an empty JSON one.
    await fetch(`${serverUrl}/api/containers/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` }
    }).catch(() => undefined);
    /*
     * **And out of the copy**, which is not tidiness — see {@link Harness.forget}.
     *
     * A fixture root is a child of Home, the busiest level in the instance, and the sidebar is a
     * virtual list: it mounts the first `viewport / row + 12` rows and no more. Every fixture this
     * suite leaves behind in the copy is a row the *offline* tree draws and the server does not, so
     * the level grows by one a spec until the row the next spec is looking for — the newest, and
     * therefore the last — is below the window and simply not in the DOM. Twenty-nine children was
     * enough. Nothing about it looks like a stale fixture from the outside.
     */
    harness.forget(id);
}

test("makes a directory with no server: it appears in the tree, named, and opens nothing", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);

        await expandOnline(page, fixture);
        await harness.goOffline();

        /*
         * **What is open before the create**, because the claim below is that nothing was added and
         * not that nothing is there.
         *
         * This suite signs in as the development account and `playwright.offline.config.ts` promises
         * it never touches the layout — that account's saved workspaces are a person's, and deleting
         * them to make an absolute count true would be this suite reaching outside itself. So a
         * pinned workspace with a tab in it is an ordinary starting state, and it was: the assertion
         * read `toHaveCount(0)` and went red on a `RocketChat (dev)` tab restored from the server,
         * with nothing about this feature wrong.
         */
        const openBefore = await page.getByTestId("layout-tab").count();

        await reveal(page, fixture.title);
        await row(page, fixture.title).click({ button: "right" });
        await page.getByRole("menuitem", { name: "New…" }).click();
        await page.getByRole("menuitem", { name: "Directory", exact: true }).click();

        /*
         * The three things the report was about, in order.
         *
         * The row exists at all — it did not, because the create wrote the container and left the
         * parent's stored listing saying what it said before, and offline nothing would ever have
         * corrected that.
         */
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused({ timeout: 15_000 });

        // It opened no tab: a directory is a place, and what happens next is that somebody types.
        await expect(page.getByTestId("layout-tab")).toHaveCount(openBefore);

        const name = `Made offline ${Date.now()}`;
        await editor.fill(name);
        await editor.press("Enter");
        await reveal(page, name);
        await expect(row(page, name)).toBeVisible({ timeout: 15_000 });

        // And it can be opened, and says it is empty rather than that it could not be read. This is
        // the one that reached the user as "failed to load contents": the pane asks for children with
        // a `limit`, and the copy had a row only for the bare path.
        await row(page, name).dblclick();
        const pane = page.locator("[data-testid=layout-instance][data-visible]");
        await expect(pane).toBeVisible({ timeout: 15_000 });
        await expect(pane).not.toContainText(/could not|failed|cannot reach/i);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/**
 * The console, which is where this one was reported from.
 *
 * A service worker in the desktop app would be a second cache in front of the one the main process
 * already keeps, filled from it — and not even one cache, because the loopback origin takes a fresh
 * port every launch, so every start would register a new worker and abandon the last one's. What a
 * person saw was neither of those: `sw.js` is asked for with `?build=…&mode=…`, the copy is keyed by
 * path *and* query, and the console got a 404 on every launch for something that should not have
 * been asked for at all.
 */
test("asks for no service worker, and logs nothing about one", async ({ page }) => {
    const complaints: string[] = [];
    page.on("console", (message) => {
        if (message.type() === "error" || /service worker/i.test(message.text())) {
            complaints.push(message.text());
        }
    });
    const requested: string[] = [];
    page.on("request", (request) => {
        if (request.url().includes("/sw.js")) {
            requested.push(request.url());
        }
    });

    await signIn(page);
    await page.waitForTimeout(1500);

    expect(requested, "the desktop app must not fetch a service worker").toEqual([]);
    expect(
        complaints.filter((line) => /service worker|sw\.js/i.test(line)),
        "and must not complain about one"
    ).toEqual([]);
    expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(false);
});

/**
 * Saying which of the two it is, which the product did not do at all.
 *
 * Somebody working offline found out from a 503 in the console. The dot is on the settings tile —
 * the one that already stands for this session and this machine — and it is drawn green as well as
 * red on purpose: an indicator that appears only when something is wrong cannot be told apart from
 * one that is broken, and the question people ask is "is it just me", which needs an answer both
 * ways.
 */
test("says whether it can reach the server, and changes when it cannot", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);
        const dot = page.getByTestId("rail-connection-dot");
        await expect(dot).toHaveAttribute("data-state", "online", { timeout: 20_000 });

        /*
         * **Timed, because the number is the requirement.** A WebSocket whose network has gone does
         * not fire `close` — nothing was shut, so it sits in `OPEN` until TCP gives up, which is
         * minutes of a shell insisting it is connected while every write fails. The client's own
         * ping/pong is what closes that gap, and this is the assertion that it does: no clicking
         * about, no request to prompt it, just the window noticing on its own.
         */
        const wentQuietAt = Date.now();
        await harness.goOffline();
        await expect(dot).toHaveAttribute("data-state", "offline", { timeout: 30_000 });
        const noticed = Date.now() - wentQuietAt;
        // eslint-disable-next-line no-console
        console.log(`noticed after ${noticed}ms`);
        expect(noticed, "the window has to notice within seconds, not minutes").toBeLessThan(20_000);

        /*
         * And back, **without a reload**. This is the half the report was about: a window left open
         * across a tunnel has to heal itself, and a backoff that has climbed to thirty seconds is not
         * the same thing as one that never gives up.
         */
        const cameBackAt = Date.now();
        await harness.goOnline();
        await expect(dot).toHaveAttribute("data-state", "online", { timeout: 60_000 });
        // eslint-disable-next-line no-console
        console.log(`recovered after ${Date.now() - cameBackAt}ms`);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/**
 * Saying that the thing on screen is not the thing that was on screen last time.
 *
 * The app installs on the way out (ADR 0101), and the shell and the plugins are fetched from whichever
 * server this is pointed at and cached (ADR 0002) — so all three update themselves, deliberately
 * without anybody reinstalling anything, and until now without anybody being told. The failure that
 * causes is not a crash: it is somebody deciding they misremembered where a button was.
 *
 * Driven by rewriting what this browser last saw, because the alternative is publishing a release in
 * the middle of a test.
 */
test("says what was updated since this machine last looked", async ({ page }) => {
    await signIn(page);

    // The first run records and says nothing — there is no "was updated" without a previous version —
    // so this reads what it wrote and puts older numbers in it.
    const stored = await page
        .waitForFunction(
            () => {
                const at = Object.keys(localStorage).find((name) => name.startsWith("note.last-seen."));
                return at ? { at, value: localStorage.getItem(at) } : null;
            },
            undefined,
            { timeout: 20_000 }
        )
        .then((handle) => handle.jsonValue())
        .catch(() => undefined);
    expect(stored, "the first launch has to record what it is running").toBeTruthy();

    const seen = JSON.parse(stored!.value!) as { app?: string; shell?: string; plugins: Record<string, string> };
    expect(seen.app, "the desktop app's own version, through the bridge").toBe("9.9.9");
    expect(Object.keys(seen.plugins).length, "and every plugin it is running").toBeGreaterThan(0);

    const [firstPlugin, secondPlugin] = Object.keys(seen.plugins);
    await page.evaluate(
        ([at, older]) => localStorage.setItem(at!, older!),
        [
            stored!.at,
            JSON.stringify({
                ...seen,
                app: "9.9.8",
                // One plugin this machine had not seen, and one whose build moved. Only the first is
                // news: a plugin's version is a digest of its build (ADR 0102), and a rebuild the
                // platform adopted on its own is not something to tell anybody about.
                plugins: {
                    ...Object.fromEntries(Object.entries(seen.plugins).filter(([id]) => id !== firstPlugin)),
                    ...(secondPlugin && { [secondPlugin]: "0000000000000000" })
                }
            })
        ]
    );

    await page.reload();
    await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });

    // The app first, and the plugin beside it. The shell's own version is deliberately *not*
    // announced when the app moved too: a new installer usually brings a new shell with it, and two
    // notices about one update is one too many.
    await expect(page.getByText("Note was updated to 9.9.9")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/was added$/).first()).toBeVisible();
    await expect(page.getByText(/ was updated$/)).toHaveCount(0);

    // And it says it once: the second launch has nothing left to compare against.
    await page.reload();
    await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2000);
    await expect(page.getByText("Note was updated to 9.9.9")).toHaveCount(0);
});

/**
 * **The network vanishing without saying so**, which is the case that was actually broken.
 *
 * A WebSocket whose network has gone does not fire `close`: nothing was shut, so it sits in `OPEN`
 * until TCP gives up — minutes of a shell insisting it is connected while everything it does quietly
 * fails. The server has pinged for a long time, but a protocol ping is answered by the browser
 * runtime and is invisible to the page, so it was the *server* noticing and nobody else.
 *
 * `goSilent` is that: the socket stays open at both ends and stops carrying anything.
 */
test("notices within seconds when the network goes quiet without closing", async ({ page }) => {
    await signIn(page);
    const dot = page.getByTestId("rail-connection-dot");
    await expect(dot).toHaveAttribute("data-state", "online", { timeout: 20_000 });

    const wentQuietAt = Date.now();
    harness.goSilent();

    await expect(dot).toHaveAttribute("data-state", "offline", { timeout: 75_000 });
    const noticed = Date.now() - wentQuietAt;
    // eslint-disable-next-line no-console
    console.log(`noticed a silent network after ${noticed}ms`);
    /*
     * **Lenient on purpose since 2026-11-27** ("even rather high latencies and low bandwidth should
     * still count as online"): a probe has eight seconds and saying offline takes two missed in a row,
     * and the core's socket allows twenty seconds of silence. A network that is merely slow stays
     * online; one that has gone silent is noticed in well under a minute — still seconds rather than
     * TCP's minutes, which is the claim. The machine knowing it has no network is instant (`offline`).
     */
    /*
     * The ping is every five seconds with four to answer, and the indicator waits for a second
     * failure before it says offline rather than reconnecting, so the mechanism's own worst case is
     * around eighteen. **The number here is the claim, not the mechanism**: seconds rather than TCP's
     * minutes, which is what the heartbeat exists for.
     *
     * It was twenty, and twenty is the mechanism's worst case with no room at all — measured 16.5s
     * with this spec alone and 24.6s in a full run, where the machine is also applying a copy of the
     * instance into a database. Failing on that is failing on how busy the box is.
     */
    expect(noticed, "a silent network has to be noticed in seconds").toBeLessThan(60_000);

    // And put the network back, or every test after this one runs into the same black hole.
    await harness.goOnline();
    await expect(dot).toHaveAttribute("data-state", "online", { timeout: 60_000 });
});

test("keeps the new row across a reload, still with no server", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);
        await expandOnline(page, fixture);
        await harness.goOffline();

        await reveal(page, fixture.title);
        await row(page, fixture.title).click({ button: "right" });
        await page.getByRole("menuitem", { name: "New…" }).click();
        await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
        const name = `Survives ${Date.now()}`;
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused({ timeout: 15_000 });
        await editor.fill(name);
        await editor.press("Enter");
        await reveal(page, name);
        await expect(row(page, name)).toBeVisible({ timeout: 15_000 });

        /*
         * A reload is the real test of the copy: the tree is drawn from what the store answers, not
         * from anything the last page was holding. A create that only looked right until the window
         * was reopened would be the same bug wearing a longer fuse.
         */
        await page.reload();
        await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });
        await expand(page, fixture.title);
        await reveal(page, name);
        await expect(row(page, name)).toBeVisible({ timeout: 15_000 });
        // And what was already there is still there: the create amended the level, it did not replace it.
        await expect(row(page, fixture.child)).toBeVisible();
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

test("renames one with no server, and the tree shows the new name after a reload", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);
        await expandOnline(page, fixture);
        await harness.goOffline();

        await reveal(page, fixture.title);
        await row(page, fixture.title).click({ button: "right" });
        await page.getByRole("menuitem", { name: "New…" }).click();
        await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
        const first = `Before ${Date.now()}`;
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused({ timeout: 15_000 });
        await editor.fill(first);
        await editor.press("Enter");
        await reveal(page, first);
        await expect(row(page, first)).toBeVisible({ timeout: 15_000 });

        const second = `After ${Date.now()}`;
        await row(page, first).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        const again = page.getByLabel("Container name");
        await expect(again).toBeFocused();
        await again.fill(second);
        await again.press("Enter");

        await page.reload();
        await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });
        await expand(page, fixture.title);
        await reveal(page, second);
        await expect(row(page, second)).toBeVisible({ timeout: 15_000 });
        await expect(page.getByRole("treeitem", { name: first, exact: true })).toHaveCount(0);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

test("deletes one with no server, and it stays gone across a reload", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);
        await expandOnline(page, fixture);
        await harness.goOffline();

        await reveal(page, fixture.title);
        await row(page, fixture.title).click({ button: "right" });
        await page.getByRole("menuitem", { name: "New…" }).click();
        await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
        const name = `Doomed ${Date.now()}`;
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused({ timeout: 15_000 });
        await editor.fill(name);
        await editor.press("Enter");
        await reveal(page, name);
        await expect(row(page, name)).toBeVisible({ timeout: 15_000 });

        const problems: string[] = [];
        page.on("console", (message) => {
            if (message.type() === "error") {
                problems.push(message.text());
            }
        });

        await row(page, name).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Delete" }).click();
        // The confirmation, which delete asks for and the other three gestures do not.
        const confirm = page.getByRole("button", { name: /delete/i }).last();
        if (await confirm.isVisible().catch(() => false)) {
            await confirm.click();
        }

        await expect(page.getByRole("treeitem", { name, exact: true })).toHaveCount(0, { timeout: 15_000 });
        /*
         * The row going is not by itself proof: the shell removes it optimistically and puts it back
         * when the request fails, and what the person reported was a 503 in the console beside a row
         * that had already gone. So the console is the assertion.
         *
         * The socket is excluded, and only the socket. It cannot connect with no server and says so
         * on a timer — that is the feature working, not a symptom.
         */
        const socket = /websocket|ws:\/\//i;
        expect(problems.filter((line) => !socket.test(line))).toEqual([]);

        await page.reload();
        await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });
        await expand(page, fixture.title);
        await expect(row(page, fixture.child)).toBeVisible({ timeout: 15_000 });
        await expect(page.getByRole("treeitem", { name, exact: true })).toHaveCount(0);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

test("takes it off the server too, once there is one again", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    harness.setToken(fixture.token);
    try {
        await signIn(page);
        await expandOnline(page, fixture);
        await harness.goOffline();

        // The child the fixture already had, which exists on the server: deleting something that was
        // only ever local would prove nothing about the queue.
        const problems: string[] = [];
        page.on("console", (message) => {
            if (message.type() === "error" && !/websocket|ws:\/\//i.test(message.text())) {
                problems.push(message.text());
            }
        });

        await row(page, fixture.child).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Delete" }).click();
        const confirm = page.getByRole("button", { name: /delete/i }).last();
        if (await confirm.isVisible().catch(() => false)) {
            await confirm.click();
        }
        await expect(page.getByRole("treeitem", { name: fixture.child, exact: true })).toHaveCount(0, {
            timeout: 15_000
        });
        expect(problems).toEqual([]);

        // It is queued, and it is queued as a bodiless DELETE: the courier declares JSON only when
        // it has something to send, because Fastify refuses an empty body that says it is JSON — and
        // a 4xx is where the courier gives up on an item for good.
        const queued = harness.outbox.pending();
        expect(queued.map((item) => item.method)).toContain("DELETE");
        expect(queued.find((item) => item.method === "DELETE")?.payload).toBeNull();

        await harness.goOnline();
        // The queue goes on the app's socket (ADR 0138), so it goes once the socket is back — which is
        // when the app itself drains it, on the welcome. Draining before that finds no connection and
        // leaves the queue as it is, as a drain with no network always has.
        await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(true);
        await harness.courier.drain();
        expect(harness.outbox.pending()).toEqual([]);

        const listed = await fetch(`${serverUrl}/api/containers/${fixture.id}/children?limit=500`, {
            headers: { authorization: `Bearer ${fixture.token}` }
        });
        const level = (await listed.json()) as { items: { title: string }[] };
        expect(level.items.map((item) => item.title)).not.toContain(fixture.child);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

test("makes the row on the server once there is one again", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    harness.setToken(fixture.token);
    try {
        await signIn(page);
        await expandOnline(page, fixture);
        await harness.goOffline();

        await reveal(page, fixture.title);
        await row(page, fixture.title).click({ button: "right" });
        await page.getByRole("menuitem", { name: "New…" }).click();
        await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
        const name = `Queued ${Date.now()}`;
        const editor = page.getByLabel("Container name");
        await expect(editor).toBeFocused({ timeout: 15_000 });
        await editor.fill(name);
        await editor.press("Enter");
        await reveal(page, name);
        await expect(row(page, name)).toBeVisible({ timeout: 15_000 });

        expect(harness.outbox.pending().length).toBeGreaterThan(0);

        await harness.goOnline();
        // The queue goes on the app's socket (ADR 0138), so it goes once the socket is back — which is
        // when the app itself drains it, on the welcome. Draining before that finds no connection and
        // leaves the queue as it is, as a drain with no network always has.
        await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(true);
        await harness.courier.drain();

        // The server now has it, under the id this machine chose while it was alone (ADR 0045).
        const listed = await fetch(`${serverUrl}/api/containers/${fixture.id}/children?limit=500`, {
            headers: { authorization: `Bearer ${fixture.token}` }
        });
        const page1 = (await listed.json()) as { items: { title: string }[] };
        expect(page1.items.map((item) => item.title)).toContain(name);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/** A chat container of this test's own, so no run inherits another's conversation. */
async function makeChat(): Promise<{ id: string; title: string; token: string }> {
    const login = await fetch(`${serverUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: adminEmail, password: adminPassword })
    });
    const { accessToken } = (await login.json()) as { accessToken: string };
    const title = `Offline chat ${Date.now()}`;
    const made = await fetch(`${serverUrl}/api/chats`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ title })
    });
    const { containerId } = (await made.json()) as { containerId: string };
    return { id: containerId, title, token: accessToken };
}

/**
 * A prompt written with no server, and the agent picking it up when there is one.
 *
 * **This replaced a version that greyed the button out**, which was the wrong answer to the right
 * observation: the agent cannot answer offline, but a prompt is worth writing down and doing late —
 * exactly the rule the outbox already applies to a mail (ADR 0042). What is asserted is therefore the
 * whole round trip: it can be written, it is visibly *not sent*, no spinner claims the agent is
 * thinking about it, and it goes on its own when the connection comes back.
 *
 * The last part is the point. Nothing is clicked after `goOnline` — a queue somebody has to poke is
 * not a queue.
 *
 * An existing conversation, deliberately. A **draft** cannot do this and is not meant to: its first
 * message has to create the chat over HTTP and switch the tab to what comes back, which is an id the
 * caller reads, and an action whose result is read may not wait. That case is asserted below.
 */
test("keeps a prompt written with no server, and sends it when there is one", async ({ page }) => {
    const chat = await makeChat();
    try {
        await signIn(page);
        await page.getByTestId("corner-agent").click();
        const panel = page.locator("[data-testid=layout-instance][data-kind=chat]");
        await expect(panel).toBeVisible();
        await panel.getByTestId("agent-history").click();
        await page.getByRole("menuitem", { name: chat.title }).click();
        await expect(panel.getByTestId("agent-composer")).toBeVisible();

        await harness.goOffline();
        await expect(page.getByTestId("rail-connection-dot")).toHaveAttribute("data-state", "offline", {
            timeout: 30_000
        });

        await panel.getByTestId("agent-composer").locator(".cm-content").click();
        await page.keyboard.type("what did I change today");
        await panel.getByTestId("agent-send").click();

        // In the transcript, said back, and marked as having gone nowhere.
        const mine = panel.locator("[data-testid=chat-message][data-role=user]");
        await expect(mine).toContainText("what did I change today");
        await expect(panel.getByTestId("chat-message-unsent")).toBeVisible();
        // And no answer being written: a spinner under a prompt nobody has been told about is the
        // product claiming the agent is thinking, which is the specific lie this avoids.
        await expect(panel.getByTestId("agent-stop")).toHaveCount(0);

        await harness.goOnline();
        await expect(page.getByTestId("rail-connection-dot")).toHaveAttribute("data-state", "online", {
            timeout: 60_000
        });
        // Sent on its own, with nothing clicked: the marker goes because the prompt did.
        await expect(panel.getByTestId("chat-message-unsent")).toHaveCount(0, { timeout: 30_000 });

        /*
         * **And the server has it**, which is the assertion that means anything. A marker
         * disappearing proves only that this window stopped drawing it; the transcript after a reload
         * is read back from `/api/chats/:id`, so a prompt that is still there was written down by the
         * thing the whole feature is about reaching.
         */
        await page.reload();
        await expect(mine).toContainText("what did I change today", { timeout: 30_000 });
        /*
         * And the agent picked it up, which is the sentence the request was written in. An agent node
         * exists in this conversation only because the server accepted `agentSend` and opened a turn
         * against it — nobody in this test asked for one after the reconnection.
         */
        await expect(panel.locator("[data-testid=chat-message][data-role=agent]")).toHaveCount(1, {
            timeout: 30_000
        });
    } finally {
        await harness.goOnline();
        await removeFixture(chat.id, chat.token);
    }
});

/**
 * The one composer that may not queue, saying so instead of failing.
 *
 * A draft is a chat tab with nothing behind it. Letting Send look ordinary here would produce the
 * failure this whole change is about — a control that looks live and only reveals itself on the press.
 */
test("says a new conversation needs a server, rather than pretending to start one", async ({ page }) => {
    await signIn(page);
    await page.getByTestId("corner-agent").click();
    const panel = page.locator("[data-testid=layout-instance][data-kind=chat]");
    await expect(panel).toBeVisible();
    await panel.getByTestId("agent-new").click();

    await panel.getByTestId("agent-composer").locator(".cm-content").click();
    await page.keyboard.type("start something new");
    await expect(panel.getByTestId("agent-send")).toBeEnabled();

    try {
        await harness.goOffline();
        await expect(page.getByTestId("rail-connection-dot")).toHaveAttribute("data-state", "offline", {
            timeout: 30_000
        });
        await expect(panel.getByTestId("agent-send")).toBeDisabled();
    } finally {
        await harness.goOnline();
    }
    await expect(page.getByTestId("rail-connection-dot")).toHaveAttribute("data-state", "online", { timeout: 60_000 });
    await expect(panel.getByTestId("agent-send")).toBeEnabled();
});

/**
 * **Something answers, and it is not the server.**
 *
 * The case the other two ways of being unreachable do not cover, and the one a report arrived about:
 * a machine reached through a forwarded port does not fail when the far end goes — the forwarder
 * replies, `401`, with a page of its own. The desktop app's whole test for "is the server there" is
 * whether a request came back, so it believes it is online, hands the 401 to the window, and serves
 * nothing out of the copy it is holding. The console fills with 401s on `/api/containers/roots`,
 * `/api/plugins/runtime` and the rest, and nothing anywhere says the word offline.
 *
 * A reload, because that is when it is worst: every one of those requests is a startup request, and
 * an app that cannot answer them has no tree, no plugins and no session.
 */
test("goes offline when something else answers for the server", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);
        await reveal(page, fixture.title);
        await expect(row(page, fixture.title)).toBeVisible({ timeout: 30_000 });

        harness.goRude();
        await page.reload();

        // The copy answers, exactly as it does when the network is simply gone.
        await reveal(page, fixture.title);
        await expect(row(page, fixture.title)).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId("rail-connection-dot")).toHaveAttribute("data-state", "offline", {
            timeout: 30_000
        });
    } finally {
        harness.goPolite();
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/**
 * The other half of the rule above: a **real** refusal still gets through.
 *
 * The risk in treating a 401 as evidence of an impostor is that every genuine one stops working too —
 * an expired session would answer from the copy for ever and nobody could be signed out. The platform
 * answers every failure in its own envelope, which is exactly what tells the two apart, so this asks
 * the server something it will really refuse and insists on hearing the refusal.
 */
test("passes a real refusal through, rather than reading it as no server", async ({ page }) => {
    await signIn(page);
    const answer = await page.evaluate(async () => {
        const response = await fetch("/api/containers/roots", {
            headers: { authorization: "Bearer nonsense.that.is.not.a.token" }
        });
        return { status: response.status, offline: response.headers.get("x-note-offline") };
    });
    expect(answer.status, "the server's own 401, not this machine's 503").toBe(401);
    expect(answer.offline, "and not marked as having been answered locally").toBeNull();
});

/**
 * A panel that does not change its mind while you are looking at it.
 *
 * The offline section asks this machine what it keeps, and until the answer arrived it drew the
 * *default* — "What you have opened", highlighted, with its limit field, above a line reading "Using
 * 0 B for 0 items on this machine" — then swapped to the real policy. Somebody opening the panel
 * watched their own setting change in front of them, and read a sentence claiming their copy was
 * empty. A default is a sensible thing to **apply** when nobody has chosen. It is never a sensible
 * thing to **display** as though somebody had.
 *
 * Slowed deliberately. The real answer takes milliseconds, so a test that let it arrive at its own
 * pace would pass against the bug — the flicker would be over before anything could look at it. The
 * bridge is replaced with one that takes its time, which is the only way to stand inside the moment
 * being fixed.
 */
test("says nothing about the offline policy until this machine has said it", async ({ page }) => {
    await page.addInitScript(bridgeScript);
    await page.addInitScript(() => {
        const bridge = (window as unknown as { note: Record<string, unknown> }).note;
        // Deliberately *not* the old fallback of "recent": an answer of "recent" could not tell a
        // fixed panel from a broken one, because the broken one guessed "recent".
        /*
         * **Held until this test lets it go**, rather than for three seconds.
         *
         * A timer is a race against the shell's own startup, and the shell won it the moment the copy
         * got big: by the time the panel was open the answer had already arrived, so "nothing is
         * claimed yet" was being asserted about a panel that had been told. The gate below cannot
         * drift — nothing resolves it but the line in the test that means to.
         */
        const opened = new Promise<void>((resolve) => {
            (window as unknown as { __answerOffline: () => void }).__answerOffline = resolve;
        });
        bridge.offline = async () => {
            await opened;
            return { ok: true, available: true, policy: { mode: "all" }, usage: { rows: 12, bytes: 3_000_000 } };
        };
    });
    await page.goto(harness.running.url);
    // `signIn` cannot be used here: it installs the bridge itself, which would overwrite the slow
    // `offline` above. So the same two lines it ends with, inline.
    const email = page.getByLabel("Email");
    const tree = page.getByTestId("container-tree");
    await expect(email.or(tree).first()).toBeVisible({ timeout: 30_000 });
    if (await email.isVisible().catch(() => false)) {
        await email.fill(adminEmail);
        await page.getByLabel("Password").fill(adminPassword);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await expect(tree).toBeVisible({ timeout: 30_000 });

    await page.getByTestId("rail-settings").click();
    // Settings → Storage since ADR 0163; the offline choices sit under its "On this machine" part.
    await page.getByRole("dialog").getByRole("button", { name: "Storage" }).click();

    // The three choices are drawn — and none of them is claimed, because nothing has been said yet.
    await expect(page.getByTestId("offline-all")).toBeVisible();
    // **These three, not everything on the page.** `data-selected` is not this panel's word: any other
    // section that grows a choice of its own can mark it the same way. A page-wide count
    // of zero was only ever true by luck about what else happened to be mounted.
    for (const option of ["offline-all", "offline-recent", "offline-nothing"]) {
        await expect(page.getByTestId(option)).not.toHaveAttribute("data-selected", "true");
    }
    await expect(page.getByTestId("offline-usage")).toHaveCount(0);

    // Then the answer, once.
    await page.evaluate(() => (window as unknown as { __answerOffline: () => void }).__answerOffline());
    await expect(page.getByTestId("offline-all")).toHaveAttribute("data-selected", "true", { timeout: 20_000 });
    await expect(page.getByTestId("offline-usage")).toBeVisible();
    // And the one the panel used to guess never was.
    await expect(page.getByTestId("offline-recent")).not.toHaveAttribute("data-selected", "true");
});

/**
 * **A request that hangs**, which is what a network going while connections are established does.
 *
 * The third way to be unreachable and the one that had no answer at all. A refused connection throws,
 * a tunnel with nothing behind it replies — this does neither: undici keeps its sockets pooled, the
 * next request is written into one whose peer is gone, and `fetch` never settles. Nothing gave up, so
 * the copy was never consulted and the window sat on a spinner for ever. Reported as "the web
 * requests are just stuck in pending state", with a sidebar item that never expands and a chat that
 * only ever says loading — and a restart looked healthy, because a fresh process has no pooled socket
 * to a dead peer.
 *
 * `goSilent` is that network exactly: it swallows without closing, which is why the request below
 * would otherwise never come back.
 */
test("gives up on a request that never begins, and answers from the copy", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);
        await reveal(page, fixture.title);
        await expect(row(page, fixture.title)).toBeVisible({ timeout: 30_000 });

        harness.goSilent();
        const asked = Date.now();
        const answer = await page.evaluate(async () => {
            const response = await fetch("/api/containers/roots");
            return { status: response.status, offline: response.headers.get("x-note-offline") };
        });
        const waited = Date.now() - asked;
        // eslint-disable-next-line no-console
        console.log(`answered a silent network after ${waited}ms`);

        // Answered at all, which is the whole point — and said where the answer came from.
        expect(answer.offline, "answered by this machine, and marked as such").toBe("1");
        expect(waited, "a spinner nobody can wait out is the bug").toBeLessThan(20_000);

        /*
         * **And the next one is quick**, which is the difference between a fix and a complaint.
         *
         * Paying the patient deadline again on every request is what made this feel broken rather than
         * fixed — "a 20s hang is still a lot" was two requests each waiting one out in turn. The
         * generosity is for doubt, and after a failure there is much less of it. Every request still
         * goes to the network first; it just stops pretending the last ten seconds did not happen.
         */
        const againAt = Date.now();
        await page.evaluate(async () => {
            await fetch("/api/containers/roots").catch(() => undefined);
        });
        const again = Date.now() - againAt;
        // eslint-disable-next-line no-console
        console.log(`and the one after it after ${again}ms`);
        expect(again, "the second wait is the one people actually sit through").toBeLessThan(5_000);
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/**
 * The green dot, explained — and the reason it was not simply an indicator bug.
 *
 * When new connections are dropped but the established socket keeps flowing, the sync socket is
 * *genuinely* alive: it answers every heartbeat, so the socket has nothing to report and the dot
 * stays green while nothing in the product works. The indicator was not wrong about the socket. It
 * was answering a question nobody asked.
 *
 * What settles it is the other half of `reachability`: the desktop app marks every answer it serves
 * out of the local copy, and that is the strong signal. So the fix is the same one — a request that
 * gives up falls back to the copy, the copy says so on the way past, and the dot goes red on the
 * evidence that actually matters, which is whether this window is getting anything from the server.
 */
test("goes red when the socket is fine and nothing else is", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    try {
        await signIn(page);
        await reveal(page, fixture.title);
        await expect(row(page, fixture.title)).toBeVisible({ timeout: 30_000 });
        const dot = page.getByTestId("rail-connection-dot");
        await expect(dot).toHaveAttribute("data-state", "online", { timeout: 20_000 });

        /*
         * **Nothing is clicked.** That is the whole assertion.
         *
         * The window learns it is offline from a header the desktop app puts on an answer it served
         * from the copy — and a window nobody is touching asks for nothing, so there is no answer and
         * no header. Reported as "without me clicking on anything, it does not even detect offline
         * after 30s", and before the probe that was exactly right: the shell would have sat there
         * looking connected until somebody touched it, and the thing they touched would have been the
         * thing that waited.
         */
        const noticedAt = Date.now();
        harness.goStalled();
        await expect(dot).toHaveAttribute("data-state", "offline", { timeout: 40_000 });
        // eslint-disable-next-line no-console
        console.log(`noticed a stalled network, untouched, after ${Date.now() - noticedAt}ms`);

        /*
         * And back, also untouched. This was the other half of the same report — "once offline, even
         * when there is network it does not come online for a rather long time" — and it has the same
         * cause read backwards: the offline mark is only cleared by an answer that does not carry it.
         */
        harness.goUnstalled();
        const backAt = Date.now();
        await expect(dot).toHaveAttribute("data-state", "online", { timeout: 40_000 });
        // eslint-disable-next-line no-console
        console.log(`came back, untouched, after ${Date.now() - backAt}ms`);
    } finally {
        harness.goUnstalled();
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/**
 * Coming back after a long spell, with nobody touching anything.
 *
 * **The number that matters is how long the ladder is.** Every test above goes offline for a few
 * seconds, and a socket that has failed twice is a second away from trying again — so they all came
 * back promptly and none of them was measuring the thing the report was about: "when it starts online
 * and transitions to offline, even after waiting for 2min it does not reconnect automatically". A
 * window that has been offline for a minute is at the top of a thirty-second backoff, and it could
 * hold a fresh answer from the server in its hand and still show red until that timer came round.
 *
 * So this one sits there first. The minute is the test.
 */
test("comes back promptly after a long spell offline, untouched", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page);
    const dot = page.getByTestId("rail-connection-dot");
    await expect(dot).toHaveAttribute("data-state", "online", { timeout: 20_000 });
    try {
        await harness.goOffline();
        await expect(dot).toHaveAttribute("data-state", "offline", { timeout: 40_000 });
        // Long enough for the reconnection backoff to reach the top of its ladder, which is where a
        // person who has been on a train is.
        await page.waitForTimeout(60_000);

        const backAt = Date.now();
        await harness.goOnline();
        await expect(dot).toHaveAttribute("data-state", "online", { timeout: 60_000 });
        const took = Date.now() - backAt;
        // eslint-disable-next-line no-console
        console.log(`came back from a long spell, untouched, after ${took}ms`);
        /*
         * One probe interval, the probe, the app's own socket coming back behind it, and a handshake.
         * Four seconds or so; twelve is the ceiling on a loaded box. **Green now means both halves**
         * — the requests *and* the app's socket to the server — so this measures more than it did
         * when it was written, and is still nowhere near the thing it is telling apart: a rung of the
         * backoff ladder is fifteen to thirty seconds and lands uniformly, so a window that waits for
         * one is usually well over this and occasionally lucky. The measurement is printed for that
         * reason — a regression shows as the figure trebling, whether or not this line catches it.
         */
        expect(took, "a window holding proof the server answered must not wait out a backoff").toBeLessThan(12_000);
    } finally {
        await harness.goOnline();
    }
});

/**
 * How long a plugin waits to be told there is no server.
 *
 * **Every plugin call is a `POST /api/plugins/:id/rpc`**, and every one of them goes through
 * `deferIfSend` — not only the sends it exists to queue, because the action's name is in the body and
 * reading the body is how it finds out. That path had a deadline written into it rather than asking
 * for the current one, so while the adaptive deadline made ordinary requests give up in two seconds,
 * every plugin call went on paying the full patient ten. Reported as "every loading rocketchat
 * channel takes 10s or so", which is a channel list, a member list and a message page each waiting
 * out a deadline meant for a server nobody had reason to doubt yet.
 *
 * Driven with `fetch` rather than through a plugin's own view, and that is the right instrument here:
 * the claim is about what the proxy does with a request, not about what a window shows, and the
 * rocketchat plugin needs a RocketChat to talk to before it will ask for anything.
 */
test("tells a plugin there is no server as fast as it tells anything else", async ({ page }) => {
    await signIn(page);
    const dot = page.getByTestId("rail-connection-dot");
    await expect(dot).toHaveAttribute("data-state", "online", { timeout: 20_000 });
    try {
        harness.goStalled();
        await expect(dot).toHaveAttribute("data-state", "offline", { timeout: 40_000 });
        // The probe owns the verdict, and it is the probe's failure — not this request's — that says
        // the server is gone. One cadence is enough for it to have happened.
        await page.waitForTimeout(8_000);

        const call = await page.evaluate(async () => {
            const at = performance.now();
            const answer = await fetch("/api/plugins/dev.note.rocketchat/rpc", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ containerId: "00000000-0000-0000-0000-000000000000", action: "channels" })
            });
            return { ms: performance.now() - at, status: answer.status, offline: answer.headers.get("x-note-offline") };
        });
        // eslint-disable-next-line no-console
        console.log(`a plugin call with no server answered in ${Math.round(call.ms)}ms`);
        expect(call.status).toBe(503);
        expect(call.offline).toBe("1");
        expect(call.ms, "a plugin call must not wait out the patient deadline").toBeLessThan(5_000);
    } finally {
        harness.goUnstalled();
        await harness.goOnline();
    }
});

/**
 * The socket that can actually die, and the one thing nobody was watching.
 *
 * **The window's socket ends in this process** (ADR 0042), on loopback, and stays open through
 * anything the network does — so every reconnection story the shell can tell is about a socket that
 * was never in danger. The one that carries sync, presence and the agent is the app's own, and it had
 * no heartbeat, no deadline on connecting, and only a `close` event to schedule the next attempt.
 *
 * A network cut at the network layer closes nothing. So that socket sat in `OPEN` for ever, and
 * `connectUpstream` will not build a second one while the first exists: the app stopped syncing
 * permanently, said nothing, and showed a green dot as soon as the HTTP probe got through again.
 * Reported as "even after waiting for 2min it does not reconnect automatically", and quitting and
 * reopening was the only thing that ever fixed it — because that is the only thing that ever built a
 * new socket.
 *
 * `goSilent` is that network: the sockets that exist are paused rather than closed, and new ones go
 * nowhere. Read off the gateway rather than off the window, because the window is precisely the place
 * this could not be seen.
 */
test("notices when its own socket to the server has died, and builds another", async ({ page }) => {
    await signIn(page);
    await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(true);
    try {
        const quietAt = Date.now();
        harness.goSilent();
        // A heartbeat and the deadline it arms: about ten seconds, and *never* is the number this is
        // being told apart from.
        await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(false);
        // eslint-disable-next-line no-console
        console.log(`the app noticed its own socket was dead after ${Date.now() - quietAt}ms`);

        const backAt = Date.now();
        await harness.goOnline();
        await expect.poll(() => harness.gateway.online, { timeout: 40_000 }).toBe(true);
        // eslint-disable-next-line no-console
        console.log(`and had another after ${Date.now() - backAt}ms`);
    } finally {
        await harness.goOnline();
    }
});

/**
 * The state the whole thing was called by its right name in a log: **pseudo-online**.
 *
 * Requests forwarded, upgrades refused — a tunnel that carries the web and not the socket. A real
 * machine spent two and a half minutes there, and the window said "Connected" for every second of it,
 * correctly by its own lights: every request came back, nothing came from the copy, and the socket it
 * can see ends in the main process and never so much as flickered.
 *
 * What was missing was any way for the app to say what it knew. It says it now, and the dot is the
 * shell's own answer to a question it could not previously ask.
 */
test("says live updates are paused when the app has lost the server and the web is fine", async ({ page }) => {
    await signIn(page);
    const dot = page.getByTestId("rail-connection-dot");
    await expect(dot).toHaveAttribute("data-state", "online", { timeout: 20_000 });
    await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(true);
    try {
        harness.refuseSockets();
        // The app loses its socket and cannot get another; the web goes on working throughout.
        await expect.poll(() => harness.gateway.online, { timeout: 30_000 }).toBe(false);
        await expect(dot).toHaveAttribute("data-state", "connecting", { timeout: 20_000 });
        // And it is *not* offline: requests are still being answered by the server, so nothing here
        // is coming out of the copy and saying so would be a second lie in place of the first.
        // `/api/health`, because a bare `fetch` from the page carries no bearer — the shell adds that
        // itself — and a 401 would say nothing about whether the server was reached. This one is
        // unauthenticated by design and is the same request the shell's own probe makes.
        const answered = await page.evaluate(async () => {
            const response = await fetch("/api/health");
            return { status: response.status, offline: response.headers.get("x-note-offline") };
        });
        expect(answered.status).toBe(200);
        expect(answered.offline).toBe(null);

        harness.refuseSockets(false);
        await expect(dot).toHaveAttribute("data-state", "online", { timeout: 40_000 });
    } finally {
        harness.refuseSockets(false);
        await harness.goOnline();
    }
});

/**
 * **The bug this suite existed for and could not see** (ADR 0041).
 *
 * "Everything" is a walk that asks for the URLs a client would, and one of them is each container's
 * CRDT snapshot. That route wanted a plugin service token; the walk carries the window's user bearer;
 * so every snapshot request on the instance was answered `401`, the walk swallowed it and reported
 * itself finished, and the copy came out holding rows, listings, projections and blobs and not one
 * document. A person who chose "Everything", waited for it, went offline and opened a page they had
 * not opened before got **an empty document** — the exact failure the setting exists to prevent.
 *
 * Nothing was in a position to notice. The desktop unit tests drive a fake server and the fake said
 * 200; the server tests exercised the route with a service token, which is the credential that always
 * worked. It takes the walk, the platform and the shell in one place, which is here.
 *
 * The container is deliberately **never opened while there is a server**: opening one is what the
 * ordinary cache path covers, and it is precisely the containers nobody has opened that this setting
 * is bought for.
 */
/**
 * The bug reported on 2026-09-01, end to end.
 *
 * The app had copied everything. It was closed; a page was made in the browser; it came back. The
 * page was in the sidebar — the shell was online, so that came from the server — but the settings
 * line's item count did not move, and offline the page opened blank while opening perfectly online.
 *
 * The walk was reading the frontier of the tree out of its own copy: a children listing counted as
 * held-and-fresh for a day, so a pass inside that window never saw the new row, never visited it,
 * never fetched its snapshot, and still reported `done` over a full bar.
 *
 * Two passes, with the page made between them, is the whole test. The first is the copy the person
 * already had; the second is the one that has to notice.
 */
test("copies a container made after the last pass, and opens it with no server", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    const words = `made after the copy ${Date.now()}`;
    const later = `Made later ${Date.now()}`;
    try {
        await signIn(page);
        const rootRow = await fetch(`${serverUrl}/api/containers/${fixture.id}`, {
            headers: { authorization: `Bearer ${fixture.token}` }
        });
        const roots = [{ ...((await rootRow.json()) as object), hasChildren: true }];

        // The copy the person already had, before any of this happened.
        const before = await harness.copyEverything(roots);
        expect(before.containers).toBe(2);

        // …and then a page made somewhere else entirely, while this app was not looking.
        const made = await fetch(`${serverUrl}/api/containers`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${fixture.token}` },
            body: JSON.stringify({ type: "document", parentId: fixture.id, title: later })
        });
        expect(made.status).toBe(201);
        const madeId = ((await made.json()) as { id: string }).id;
        const written = await fetch(`${serverUrl}/api/containers/${madeId}/content`, {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: `Bearer ${fixture.token}` },
            body: JSON.stringify({ text: words, mode: "replace" })
        });
        expect(written.status).toBe(200);

        /*
         * **Wait out the feed's settle window before asking for the next pass.**
         *
         * The change feed will not let a watermark past anything younger than
         * `CHANGE_SETTLE_SECONDS` — two on the dev stack, sixty in production — because a transaction
         * can take a lower sequence number than one that commits before it, and without that margin a
         * reader could step over a change nothing would mention again (ADR 0103). A test that writes
         * and syncs in the same second is simply faster than the server is willing to be sure, and the
         * only honest fix is to be slower than it. Not a `waitForTimeout` on a hunch: this number is
         * the setting, plus room.
         */
        await page.waitForTimeout(4_000);

        /*
         * The next pass, which since ADR 0103 reads the change feed rather than walking the tree.
         *
         * So `containers` is no longer a count of this fixture: the feed is instance-wide and
         * ACL-filtered, and this account can read a development instance's worth of other things that
         * also changed. It used to be `toBe(3)` — the number that was wrongly two, over a bar that said
         * it had finished — and asserting an exact count now would be asserting how busy the box is.
         * What the test is actually about is below, offline: the row is in the tree and the words are
         * in the page.
         */
        const after = await harness.catchUp(roots);
        expect(after.containers).toBeGreaterThanOrEqual(1);
        expect(after.documents).toBeGreaterThanOrEqual(1);

        await harness.goOffline();
        await page.reload();
        await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });

        // The fixture is the copy's only root, so its level is the one the sidebar draws (ADR 0135).
        await expect(row(page, later)).toBeVisible({ timeout: 30_000 });
        await row(page, later).click();
        await expect(page.getByText(words, { exact: false }).first()).toBeVisible({ timeout: 30_000 });
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

test("opens a document it has never opened, with no server, and the words are there", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    const words = `copied before the train ${Date.now()}`;
    try {
        // Content on the child, written the way anything else writes it. This is what has to survive
        // the copy; a snapshot that arrives empty renders exactly like no snapshot at all.
        const child = await fetch(`${serverUrl}/api/containers/${fixture.id}/children?limit=200`, {
            headers: { authorization: `Bearer ${fixture.token}` }
        });
        const documentId = ((await child.json()) as { items: { id: string; title: string }[] }).items.find(
            (item) => item.title === fixture.child
        )!.id;
        const written = await fetch(`${serverUrl}/api/containers/${documentId}/content`, {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: `Bearer ${fixture.token}` },
            body: JSON.stringify({ text: words, mode: "replace" })
        });
        expect(written.status).toBe(200);

        // Signing in is what gives the origin a bearer to walk with — the walk has no credential of
        // its own, which is the whole reason it was asking with a user's.
        await signIn(page);

        // The server's own row for the fixture, not one made up here: it is written into the copy as
        // the answer to `/api/containers/roots`, so the shell draws the tree from it — and a row with
        // no `title` is a row with no name in the sidebar.
        const rootRow = await fetch(`${serverUrl}/api/containers/${fixture.id}`, {
            headers: { authorization: `Bearer ${fixture.token}` }
        });
        const copied = await harness.copyEverything([{ ...((await rootRow.json()) as object), hasChildren: true }]);
        // The number that was silently zero. Both documents: the directory's tree and the child's
        // content. Asserting it here as well as in the unit suite is deliberate — this is the one
        // that talks to the real route.
        expect(copied.containers).toBe(2);
        expect(copied.documents).toBeGreaterThanOrEqual(1);

        await harness.goOffline();
        await page.reload();
        await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });

        /*
         * Clicked, not navigated to: the shell restores its layout over any URL it is given.
         *
         * No chevron to expand first. `copyEverything` made the fixture the copy's only **root**, and
         * the sidebar draws a root as the section it hangs its tree under rather than as a row in it —
         * so the document is already on screen, and the fixture's own title is not a `treeitem` at all.
         * True again since the shell asks for roots rather than drawing the whole copy (ADR 0135).
         */
        await expect(row(page, fixture.child)).toBeVisible({ timeout: 30_000 });
        await row(page, fixture.child).click();

        // The words themselves, in the editor, with nothing to fetch them from.
        await expect(page.getByText(words, { exact: false }).first()).toBeVisible({ timeout: 30_000 });
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/**
 * **A level, paged and sorted offline in shapes nothing ever fetched** (ADR 0135).
 *
 * The verification the plan named for the cursor work, and the one assertion that cannot pass against
 * a copy of remembered answers. The old store was keyed by path *and query*: the walk stored
 * `?limit=200` and the shell asked with `?limit=200`, so those two agreed and everything else was a
 * miss — a level asked for two at a time, or asked for backwards, was a `503` under a folder the
 * person was looking straight at. It could not be fixed by rewriting keys either, which is what the
 * `limit` carve-out in the old `store/paths.ts` was and why it only ever covered `limit`.
 *
 * Answered from rows, paging and ordering are `where` clauses over a level this machine holds, so the
 * shapes below are not special: they are simply questions, and the copy can answer questions.
 *
 * The URLs are built the way `api.listChildren` builds them for those options, because what is being
 * tested is the door the product uses — `LocalOrigin`, over the app's own origin — rather than the
 * model underneath it, which the unit suite drives directly.
 */
test("pages and reorders a level with no server, in shapes nothing ever asked for", async ({ page }) => {
    const fixture = await makeFixtureRoot();
    const titles = ["Delta", "Alpha", "Echo", "Bravo", "Charlie"];
    try {
        for (const title of titles) {
            const made = await fetch(`${serverUrl}/api/containers`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${fixture.token}` },
                body: JSON.stringify({ type: "document", parentId: fixture.id, title })
            });
            expect(made.status).toBe(201);
        }

        await signIn(page);
        // Opened while there is still a server, which is the only thing that puts the level here —
        // and it puts it here as one page of two hundred, which is the shape being departed from.
        await expandOnline(page, fixture);
        await expect(row(page, "Charlie")).toBeVisible({ timeout: 15_000 });
        await harness.goOffline();

        const level = await page.evaluate(async (id) => {
            const read = async (search: string) => {
                const response = await fetch(`/api/containers/${id}/children?${search}`);
                return { status: response.status, body: (await response.json()) as Record<string, unknown> };
            };

            // Two at a time, following the cursor — every URL after the first is one no walk has ever
            // stored, because a cursor is a value the copy would have had to answer to know.
            const pages: { status: number; titles: string[]; cursor: string | null }[] = [];
            let after: string | undefined;
            for (let guard = 0; guard < 10; guard += 1) {
                const answer = await read(`limit=2${after ? `&after=${after}` : ""}`);
                const items = (answer.body.items ?? []) as { title: string }[];
                const cursor = (answer.body.nextCursor ?? null) as string | null;
                pages.push({ status: answer.status, titles: items.map((item) => item.title), cursor });
                if (!cursor) break;
                after = cursor;
            }

            // And backwards by title, which is neither the order nor the limit anything fetched.
            const reversed = await read("limit=500&sort=title&dir=desc");
            return {
                pages,
                reversed: {
                    status: reversed.status,
                    titles: ((reversed.body.items ?? []) as { title: string }[]).map((item) => item.title)
                }
            };
        }, fixture.id);

        // Every page answered, and the pages concatenate to the level exactly once and in order.
        expect(level.pages.every((one) => one.status === 200)).toBe(true);
        expect(level.pages.length).toBeGreaterThan(1);
        const walked = level.pages.flatMap((one) => one.titles);
        expect(new Set(walked).size).toBe(walked.length);
        expect([...walked].sort()).toEqual([...titles, fixture.child].sort());
        expect(level.pages.at(-1)!.cursor).toBeNull();

        // And the other order, which no stored URL could have carried.
        expect(level.reversed.status).toBe(200);
        expect(level.reversed.titles).toEqual([...titles, fixture.child].sort().reverse());
    } finally {
        await harness.goOnline();
        await removeFixture(fixture.id, fixture.token);
    }
});

/**
 * **The window that was *launched* with no server, and a settled one at that** (2026-09-10).
 *
 * Every other spec here signs in online first, so the app is holding a credential a server issued
 * before anything else happens. An app launched with no server is not: it continues the session
 * itself, and what a window then says `hello` with is a placeholder no server has ever seen — right
 * to refuse to dial with, and nothing replaced it. An access token is swapped when something refuses
 * it, and offline nothing refuses.
 *
 * **The settle is the test.** Without it this passes for the wrong reason: a page that still has
 * failed work retries it the instant the network returns, gets a 401 on the placeholder and refreshes
 * by accident — which is exactly why the first version of this recovered in a second while the
 * reporter's app sat there. A window somebody has left alone asks for nothing at all, and the log
 * from that machine shows it: the server was reachable at 11:32 and had still not been dialled at
 * 11:37, with no `dialling the server` line in between.
 *
 * Asserted on the gateway's own credential rather than on the dot, because that is the thing that was
 * missing; the dot is downstream of it.
 */
test("comes online after starting with no server, with nobody touching the window", async ({ page }) => {
    test.setTimeout(240_000);
    await signIn(page);
    const dot = page.getByTestId("rail-connection-dot");
    await expect(dot).toHaveAttribute("data-state", "online", { timeout: 20_000 });

    await harness.goOffline();
    await expect(dot).toHaveAttribute("data-state", "offline", { timeout: 40_000 });
    // The launch: this window has never had a session a server issued.
    await page.reload();
    await expect(page.getByTestId("container-tree")).toBeVisible({ timeout: 30_000 });
    await expect(dot).toHaveAttribute("data-state", "offline", { timeout: 40_000 });
    expect(harness.gateway.token, "a placeholder is not a credential to dial with").toBeUndefined();

    // Long enough that everything the page wanted has either arrived or given up.
    await page.waitForTimeout(20_000);

    try {
        await harness.goOnline();
        await expect(dot).toHaveAttribute("data-state", "online", { timeout: 60_000 });
        expect(harness.gateway.token, "the window hands over what it got").toBeDefined();
    } finally {
        await harness.goOnline();
    }
});
