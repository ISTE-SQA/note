import { expect, test, type Page } from "@playwright/test";
import { adminApi, adminEmail, adminPassword, createContainer, testsRootId, type Admin } from "./fixtures.js";

/**
 * A room bigger than the window, in a real browser (ADR 0069, ADR 0179).
 *
 * **Why this can exist without a RocketChat.** The transcript reads the platform's own copy and
 * nothing else — "nothing here talks to RocketChat" is the first line of `load()` — so a room is a
 * `rocketchat-channel` with `rocketchat-message` children, and both are types a person may create.
 * What is under test is the browser half: how many rows are mounted, which ones, and what happens at
 * each end of the window.
 *
 * **Why it has to be a browser.** Every property here is a property of the real DOM. "Stops rendering
 * what is off the bottom" is a count of mounted components; "keeps the reader's place" is a scroll
 * offset after a layout; and the reveal is the one that was reported — it was measured in seconds,
 * and seconds are not something a unit test of a pure function can be wrong about.
 *
 * The bug this pins, stated as the reporter saw it: a message that was in the room and findable by
 * search did not appear at the bottom of the chat, and clicking the search hit lagged for seconds and
 * then opened it in a tab instead of showing it in place.
 */

/** Comfortably more than `MOUNTED_MAX` (200), so paging up has to drop rows off the bottom. */
const MESSAGES = 260;
/** `lib/window.ts`. Duplicated rather than imported: a spec asserting the bound must not read it. */
const MOUNTED_MAX = 200;
/** `lib/window.ts` again: how many messages the room opens on. */
const PAGE = 50;

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

/**
 * A channel with {@link MESSAGES} messages in it, oldest first — which is the order ADR 0069 makes
 * the mirror write them in, and therefore the order the tree is in.
 *
 * Created in series on purpose. The platform caps writes at 600 a minute and a burst of 260 parallel
 * creations spends that cap in a few seconds; in series it stays inside it, and the ids come back in
 * the order they were asked for, which is what makes `at` and tree order agree.
 */
async function seedRoom(admin: Admin): Promise<{ roomId: string; ids: string[]; titles: string[] }> {
    const root = await testsRootId(admin);
    const serverId = await createContainer(admin, root, "rocketchat-server", "Chat fixture server", {
        url: "http://chat.invalid"
    });
    const groupId = await createContainer(admin, serverId, "rocketchat-group", "Channels", { group: "channels" });
    const roomId = await createContainer(admin, groupId, "rocketchat-channel", "big-room", {
        channelId: "BIGROOM",
        kind: "c",
        // Nothing above what is seeded, so the top of the window is the top of the room and the
        // transcript says so rather than offering to import more.
        reachedStart: true,
        lastSync: "2026-01-01T00:00:00.000Z"
    });

    const ids: string[] = [];
    const titles: string[] = [];
    for (let index = 0; index < MESSAGES; index += 1) {
        const title = `line ${String(index).padStart(3, "0")}`;
        titles.push(title);
        ids.push(
            await createContainer(admin, roomId, "rocketchat-message", title, {
                messageId: `m${index}`,
                at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
                authorId: "u1",
                authorName: "Anna",
                username: "anna"
            })
        );
    }
    return { roomId, ids, titles };
}

/**
 * The pane in front.
 *
 * Everything below is scoped to it, and that is not tidiness: a pane keeps recently-shown tabs
 * **mounted and merely hidden**, so a room opened earlier in the run is still in the document with
 * its own transcript in whatever state it was left. Counting rows across the page therefore counts
 * two windows, and asserting that the newest message is gone finds the copy in the hidden tab and
 * fails on a component that is behaving perfectly.
 */
function shown(page: Page) {
    return page.locator("[data-testid=layout-instance][data-visible]");
}

function messages(page: Page) {
    return shown(page).locator("[data-slot=chat-message]");
}

/**
 * One message row, by the container it draws.
 *
 * By id rather than by its text, because a seeded message has no body: the mirror writes a message's
 * markdown as a second step (`storeMessage`) and this fixture does not, so what is on screen is the
 * row, its author and its time. The row is the thing under test in any case — "is this mounted" is
 * the question, and the id is what answers it without depending on what is written in it.
 */
function rowFor(page: Page, id: string) {
    return shown(page).locator(`[data-slot=chat-message][data-container-id="${id}"]`);
}

/** The transcript's own scroller, which is the one the window is measured in. */
function log(page: Page) {
    return shown(page).locator("[data-slot=chat-log] [data-reka-scroll-area-viewport]").first();
}

test.describe("a room bigger than the window", () => {
    let admin: Admin;
    let room: Awaited<ReturnType<typeof seedRoom>>;

    test.beforeAll(async () => {
        admin = await adminApi();
        room = await seedRoom(admin);
    });

    test("opens on the newest page, and draws that rather than the room", async ({ page }) => {
        await signIn(page);
        await page.goto(`/c/${room.roomId}`);

        // The newest message is on screen, which is the whole of what the reporter could not get.
        await expect(rowFor(page, room.ids.at(-1)!)).toBeVisible();

        const mounted = await messages(page).count();
        expect(mounted).toBeGreaterThan(0);
        // A page, not a room. This is the assertion that fails against the version that read every
        // child of the room and drew the newest forty of them.
        expect(mounted).toBeLessThanOrEqual(MOUNTED_MAX);
        expect(mounted).toBeLessThan(MESSAGES);

        // And the oldest message is nowhere near mounted.
        await expect(rowFor(page, room.ids[0]!)).toHaveCount(0);
    });

    /**
     * A room opens on the screenful of its newest messages, and the rest of its first page is drawn
     * above them afterwards (ADR 0179, 2026-09-29). What must hold is that the page does get drawn,
     * all of it, and that drawing it above the reader did not move what the reader is looking at.
     */
    test("draws the rest of the first page above the newest messages, where the reader is", async ({ page }) => {
        await signIn(page);
        await page.goto(`/c/${room.roomId}`);
        await expect(rowFor(page, room.ids.at(-1)!)).toBeVisible();

        // The oldest message of the first page is drawn in the end, and the one before it is not:
        // it is the page that was read, drawn late, not more of the room.
        await expect(rowFor(page, room.ids.at(-PAGE)!)).toHaveCount(1);
        await expect(rowFor(page, room.ids.at(-PAGE - 1)!)).toHaveCount(0);

        await expect(rowFor(page, room.ids.at(-1)!)).toBeInViewport();
        const fromBottom = await log(page).evaluate(
            (element) => element.scrollHeight - element.scrollTop - element.clientHeight
        );
        expect(fromBottom).toBeLessThan(2);
    });

    test("drops what is off the bottom as the reader goes up", async ({ page }) => {
        // Paging up to the trim is a handful of round trips, and the default thirty seconds is for a
        // test that makes one.
        test.setTimeout(90_000);
        await signIn(page);
        await page.goto(`/c/${room.roomId}`);
        await expect(rowFor(page, room.ids.at(-1)!)).toBeVisible();

        /*
         * Up, a page at a time, until the window has left the present — **with a wheel**.
         *
         * Writing `scrollTop` from `evaluate` does not do it, and the reason is a feature rather than
         * a test artefact. The transcript gives up its pin on the newest message only for scrolling it
         * can attribute to the reader (`readerAt`: a wheel, a touch, a scroll key, a press on the
         * scrollbar), because layout moves the scroller by itself all the time and the layout does not
         * decide where the reader wants to be. A programmatic `scrollTop` looks exactly like layout, so
         * the pin stays up and every page that arrives snaps the view back to the bottom — the test
         * fights the component and one of them wins by a few milliseconds.
         *
         * Retried as a block rather than paced by a fixed wait: each round is a request for the page
         * above plus a request for its bodies.
         */
        const viewport = log(page);
        await viewport.hover();
        await expect(async () => {
            await page.mouse.wheel(0, -3000);
            await expect(shown(page).getByRole("button", { name: "Jump to the present" })).toBeVisible({
                timeout: 2000
            });
        }).toPass({ timeout: 45_000 });

        // Still bounded: the window grew at the top and gave up the same rows at the bottom.
        expect(await messages(page).count()).toBeLessThanOrEqual(MOUNTED_MAX);
        // The newest message is no longer drawn, which is the question asked in the report:
        // "when I scroll up, does it stop rendering the stuff at the bottom?"
        await expect(rowFor(page, room.ids.at(-1)!)).toHaveCount(0);

        // And there is a way back, because scrolling down can no longer reach the end on its own.
        await shown(page).getByRole("button", { name: "Jump to the present" }).click();
        await expect(rowFor(page, room.ids.at(-1)!)).toBeVisible();
        expect(await messages(page).count()).toBeLessThanOrEqual(MOUNTED_MAX);
    });

    /**
     * The reported failure, in the form it was reported: a message far back, reached from elsewhere.
     *
     * The old path widened the transcript to hold everything between the newest message and this one
     * and waited for all of it — which on the reporter's room was 5,881 rows, six seconds, and then
     * the message opening in a tab instead. The window now loads the pages either side of it, so this
     * is two requests whether the message is ten back or ten thousand.
     */
    test("shows a message from the far past in place, without loading everything since", async ({ page }) => {
        await signIn(page);
        await page.goto(`/c/${room.roomId}`);
        await expect(rowFor(page, room.ids.at(-1)!)).toBeVisible();

        const target = 12;
        const started = Date.now();
        await page.goto(`/c/${room.ids[target]!}`);

        // Drawn in the room's own transcript, not as a lone message in a tab of its own.
        await expect(rowFor(page, room.ids[target]!)).toBeVisible({ timeout: 10_000 });
        // Its neighbours came with it, which is what "around" means and what a tab would not have.
        await expect(rowFor(page, room.ids[target + 1]!)).toBeVisible();

        // Comfortably under the six-second `settles` timeout that used to expire before giving up.
        expect(Date.now() - started).toBeLessThan(8000);
        // Still a window: the messages in between were never mounted.
        expect(await messages(page).count()).toBeLessThanOrEqual(MOUNTED_MAX);
        await expect(rowFor(page, room.ids.at(-1)!)).toHaveCount(0);
    });

    /**
     * Reported 2026-09-16: "when I have an embed and press enter, it makes a newline instead of
     * sending it; the newline should only be done on shift+enter".
     *
     * A container dropped into the message box becomes a **card**, and a card arrives selected. The
     * block-embed keymap binds Return on a selected card to "open a line under it" — right in a page,
     * where carrying on writing after a card is the only thing the key can mean, and wrong in a
     * composer, where Return posts the message. Both keymaps sat at `Prec.high` and the embed one is
     * assembled first, so it won.
     *
     * Asserted as "the box did not grow a line", which is the reported symptom stated directly and
     * needs no RocketChat at the other end: the fixture's server is `chat.invalid`, so the send is
     * attempted and fails, and what matters here is that it was attempted at all.
     */
    test("sends on Enter with a card in the box, rather than opening a line under it", async ({ page }) => {
        test.setTimeout(90_000);
        const embedded = await createContainer(admin, await testsRootId(admin), "document", `Embed me ${Date.now()}`);

        await signIn(page);
        await page.goto(`/c/${room.roomId}`);
        await expect(rowFor(page, room.ids.at(-1)!)).toBeVisible();

        // The box is a placeholder until it is asked for; the editor mounts on the first click.
        await shown(page).getByRole("button", { name: "Write a message…" }).click();
        const composer = shown(page).locator("[data-slot=chat-composer]");
        const content = composer.locator(".cm-content").first();
        await expect(content).toBeVisible();

        /*
         * The state the report is about: a **selected card** in the message box.
         *
         * A drop is how somebody gets there, and driving one here is not worth what it costs — the
         * drag lands on the shell as well as on the composer and moves which pane is in front. The
         * keyboard reaches the same state: ArrowDown from the line above steps onto a block embed and
         * selects it (`embed-nav.ts`), which is precisely what a drop leaves behind.
         */
        await content.click();
        await page.keyboard.insertText(`before\n!embed[${embedded}]{mode=embed}`);
        await expect(composer.locator(".cm-note-embed-block").first()).toBeVisible({ timeout: 10_000 });
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("Home");
        await page.keyboard.press("ArrowDown");

        /*
         * The composer's **own** document, read from CodeMirror rather than counted in the DOM.
         *
         * An embedded container is a plugin view in a shadow root, and Playwright's selectors pierce
         * those — so `.cm-line` inside the composer counts the lines of the *embedded document's*
         * editor too, and a probe written that way reports a newline belonging to somebody else's
         * editor. `cmTile` is the property this version of CodeMirror hangs its view off.
         */
        const doc = async (): Promise<string> =>
            content.evaluate((element) =>
                (
                    element as unknown as { cmTile: { view: { state: { doc: { toString(): string } } } } }
                ).cmTile.view.state.doc.toString()
            );

        await expect.poll(doc).toContain("!embed[");
        const before = await doc();

        await page.keyboard.press("Enter");
        await page.waitForTimeout(1500);

        // Sent, so the box is empty: since ADR 0025 the draft becomes a pending row the moment Return
        // is a send, whether or not the fixture's `chat.invalid` server then takes it. With the keymaps
        // the other way round this is `before + "\n"`, and the message never goes.
        expect(before).toContain("before");
        await expect.poll(doc).toBe("");
    });

    /**
     * ADR 0179, decision 4. A message arriving is spliced into the window rather than reloading the
     * room — and the old code could not have shown this one at all, because on a room this size it
     * read the oldest 2,400 children and this one is not among them.
     */
    test("shows a message that arrives while the room is open", async ({ page }) => {
        await signIn(page);
        await page.goto(`/c/${room.roomId}`);
        await expect(rowFor(page, room.ids.at(-1)!)).toBeVisible();

        const live = await createContainer(admin, room.roomId, "rocketchat-message", "said just now", {
            messageId: "live-1",
            at: new Date(Date.UTC(2026, 0, 2, 0, 0)).toISOString(),
            authorId: "u1",
            authorName: "Anna",
            username: "anna"
        });

        await expect(rowFor(page, live)).toBeVisible({ timeout: 15_000 });
        expect(await messages(page).count()).toBeLessThanOrEqual(MOUNTED_MAX);
    });
});
