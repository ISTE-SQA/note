import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    expandRow,
    pluginOrigin,
    revealRow,
    testsRoot,
    testsRootId
} from "./fixtures.js";

/**
 * Reading one appointment without leaving the week (§7.9).
 *
 * A click on an event opens a **card** over the calendar, holding the event's own view — the same
 * view the tab shows, mounted through `ui.embed` — and the tab is what the one button in it is for.
 * The same card answers a click on an event embedded in a page, where the reader is in the middle of
 * a document and has even less to gain from losing it.
 *
 * Both are only assertable in a browser. The card's content is the event's view **inside a second
 * shadow root**, which is the part that cannot be unit-tested at all: the height chain that lets it
 * scroll, the portalled date fields that must not dismiss it, and the loop guard that decides which
 * of the two mounting routes a caller may use are all properties of the real DOM.
 */

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

function row(page: Page, title: string) {
    return page.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

/** The instance in front, since a pane keeps recently-shown tabs mounted and merely hidden. */
function shown(page: Page) {
    return page.locator("[data-testid=layout-instance][data-visible]");
}

function tab(page: Page, title: string) {
    return page.getByTestId("layout-tab").filter({ hasText: title });
}

/**
 * One calendar with one entry in it, made through the API.
 *
 * The entry carries no config, which is not laziness: `readEvent` fills an empty one in with the next
 * full hour **today**, so the month view opens on the month the fixture is in and the chip is on
 * screen without the test having to page anywhere. Filed directly under the calendar rather than in a
 * year/month folder, which `loadEntries` reads either way.
 */
async function seed(
    calendarTitle: string,
    eventTitle: string,
    config?: Record<string, unknown>
): Promise<{ calendar: string; event: string }> {
    const admin = await adminApi();
    const calendar = await createContainer(admin, await testsRootId(admin), "calendar", calendarTitle);
    const event = await createContainer(admin, calendar, "calendar-event", eventTitle, config);
    await admin.api.dispose();
    return { calendar, event };
}

/**
 * Puts a container into the document that is open, by dragging its row in — the way a person does it.
 *
 * Two moves after the press, because Playwright's first move starts the drag and dispatches nothing;
 * only from the second does the editor see `dragover`.
 */
async function dragIntoTheOpenPage(page: Page, title: string): Promise<void> {
    const source = (await row(page, title).boundingBox())!;
    const view = (await shown(page).getByTestId("document-view").first().boundingBox())!;
    const x = view.x + view.width / 2;
    const y = view.y + view.height / 2;
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 8 });
    await page.mouse.move(x, y, { steps: 2 });
    await page.mouse.up();
}

/** A page in the fixture directory, made the way a person makes one. */
async function makePage(page: Page, title: string): Promise<void> {
    // Called once per fixture, so by the third one the tree may be scrolled past `Tests` — and a row
    // outside the virtual window is not in the DOM. See `shell.spec.ts`.
    await revealRow(page, testsRoot);
    await row(page, testsRoot).click({ button: "right" });
    await page.getByRole("menuitem", { name: "New…" }).click();
    await page.getByRole("menuitem", { name: "Document", exact: true }).click();
    const naming = page.getByLabel("Container name");
    await expect(naming).toBeFocused();
    await naming.fill(title);
    await naming.press("Enter");
    // And again for the new row: the reveal above scrolled the tree to the top, and this one is at
    // the far end of a level that grows by a fixture per test.
    await revealRow(page, title);
    await row(page, title).click();
    await expect(shown(page).getByTestId("document-view").first()).toBeVisible({ timeout: 15_000 });
}

/** Opens the fixture directory, so a container made through the API can be clicked here. */
async function openFixtures(page: Page, expected: string): Promise<void> {
    await expandRow(page, testsRoot);
    await expect(row(page, expected)).toBeVisible();
}

test.describe("an event opens as a card", () => {
    test.beforeAll(async () => {
        const { api, token } = await adminApi();
        // The document plugin because the second test embeds an event in a page, which is the case
        // that proves the card is the answer to *opening* an event and not to clicking a grid.
        for (const name of ["calendar", "document", "directory"]) {
            const response = await api.post("/api/plugins", {
                headers: { authorization: `Bearer ${token}` },
                data: { url: `${pluginOrigin}/${name}` }
            });
            expect(response.ok(), `installing the ${name} plugin returned ${response.status()}`).toBeTruthy();
        }
        await testsRootId({ api, token });
        await api.dispose();
    });

    /**
     * The grid's route into the card: `ui.embed`, because the calendar's context is the *calendar's*
     * and only the shell can make one for an entry. What proves it arrived is the title **input** —
     * the event's own editable view, not a summary of it drawn twice.
     */
    test("clicking an entry shows its view beside the chip, and leaves the week where it is", async ({ page }) => {
        const stamp = Date.now();
        const calendarTitle = `Calendar ${stamp}`;
        const eventTitle = `Kickoff ${stamp}`;
        await seed(calendarTitle, eventTitle);

        await signIn(page);
        await openFixtures(page, calendarTitle);
        await row(page, calendarTitle).click();
        const chip = shown(page).locator("[data-entry]").filter({ hasText: eventTitle }).first();
        await expect(chip).toBeVisible({ timeout: 15_000 });

        await chip.click();

        const card = page.getByTestId("event-card");
        await expect(card).toBeVisible();
        await expect(card.getByLabel("Title")).toHaveValue(eventTitle, { timeout: 15_000 });
        // The whole point of the card: the calendar is still the thing on screen, and no tab was
        // spent on a question this size.
        await expect(tab(page, eventTitle)).toHaveCount(0);
        await expect(chip).toBeVisible();

        // Beside the chip, never over it (`entryBox`, `sideForBox`): a card that hides its own
        // subject has answered the question by taking the question away.
        const over = (await chip.boundingBox())!;
        const box = (await card.boundingBox())!;
        const overlaps =
            box.x < over.x + over.width &&
            box.x + box.width > over.x &&
            box.y < over.y + over.height &&
            box.y + box.height > over.y;
        expect(overlaps, "the card must not cover the chip it was opened from").toBe(false);

        /*
         * The card holds the *whole* view, so it has to scroll — and it is a `ScrollArea` inside a box
         * with no definite height, which is exactly the arrangement that silently does not
         * (`.scroll-area-bounded`, `@note/ui/base.css`). The first attempt clipped the notes off with
         * no scrollbar to notice, so the assertion is on the measurement rather than on the picture.
         */
        const scrolls = await card.evaluate((element: HTMLElement) => {
            const find = (root: ParentNode): HTMLElement | null => {
                const hit = root.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]");
                if (hit) {
                    return hit;
                }
                for (const child of root.querySelectorAll("*")) {
                    const nested = child.shadowRoot ? find(child.shadowRoot) : null;
                    if (nested) {
                        return nested;
                    }
                }
                return null;
            };
            const viewport = find(element);
            return viewport ? viewport.scrollHeight > viewport.clientHeight : null;
        });
        expect(scrolls, "the event's view must scroll inside the card rather than be clipped").toBe(true);

        // And the way out of it is the tab, which is the one thing the card adds to the view.
        await card.getByTestId("event-card-open").click();
        await expect(tab(page, eventTitle)).toHaveCount(1);
        await expect(page.getByTestId("event-card")).toHaveCount(0);
    });

    /**
     * **An appointment clicked anywhere but the week goes to the week** (ADR 0087).
     *
     * This card is the width of the event's whole form. Drawn over the document — or the chat message
     * — somebody is reading, it covers what they were reading in order to answer a question they
     * asked about it, and it does that where there is no room for the days either side that are the
     * rest of the answer. So an embedded event opens the entry the ordinary way, the calendar it
     * lives in captures it, and the card opens there.
     *
     * The card still opens **on its own**, which is the half worth asserting: arriving at a wall of
     * thirty chips with one of them flashing is arriving somewhere, not being answered.
     */
    test("clicking an event embedded in a page opens it on the week", async ({ page }) => {
        const stamp = Date.now();
        const calendarTitle = `Diary ${stamp}`;
        const eventTitle = `Handover ${stamp}`;
        await seed(calendarTitle, eventTitle);

        await signIn(page);
        await openFixtures(page, calendarTitle);

        await makePage(page, `Notes ${stamp}`);

        // The entry is a child of the calendar, so the row has to be uncovered before it can be dragged.
        await expandRow(page, calendarTitle);
        await dragIntoTheOpenPage(page, eventTitle);

        const embed = shown(page).getByTestId("event-embed-open").first();
        await expect(embed).toBeVisible({ timeout: 15_000 });
        await embed.click();

        // The calendar, and not the appointment: capture is the whole point of the route.
        await expect(tab(page, calendarTitle)).toHaveCount(1);
        await expect(tab(page, eventTitle)).toHaveCount(0);
        const card = page.getByTestId("event-card");
        await expect(card).toBeVisible({ timeout: 15_000 });
        await expect(card.getByLabel("Title")).toHaveValue(eventTitle, { timeout: 15_000 });
        // And it is on the week, not over the page that was being read.
        await expect(shown(page).getByTestId("document-view")).toHaveCount(0);
    });

    /**
     * **An embedded _calendar_ is the one place the card is wrong**, and the reason is the page it is
     * in: an agenda in the margin of a document is a reminder of what is coming, and a popover the
     * width of the event's whole form opened over the paragraph being read covers the page to answer
     * a question asked about the page. So a row there opens the entry the ordinary way, this calendar
     * captures it (ADR 0087), and the card is drawn on the week where there is room for it.
     *
     * The calendar is deliberately **not** open in a tab first. That is the case the whole path turns
     * on: capture has to wait for a tab that is still mounting, while an instance of the very same
     * container — this embed — is already registered. Handing the reveal to that one scrolled the
     * document nobody asked to scroll and left the new tab sitting on today.
     */
    test("an entry clicked in an embedded calendar opens the calendar, with the card on it", async ({ page }) => {
        const stamp = Date.now();
        const calendarTitle = `Agenda ${stamp}`;
        const eventTitle = `Standup ${stamp}`;
        await seed(calendarTitle, eventTitle);

        await signIn(page);
        await openFixtures(page, calendarTitle);
        await makePage(page, `Margin ${stamp}`);
        await dragIntoTheOpenPage(page, calendarTitle);

        const agendaRow = shown(page).locator("[data-entry]").filter({ hasText: eventTitle }).first();
        await expect(agendaRow).toBeVisible({ timeout: 15_000 });
        await agendaRow.click();

        // The calendar, in a tab of its own — and the appointment still has none.
        await expect(tab(page, calendarTitle)).toHaveCount(1);
        await expect(tab(page, eventTitle)).toHaveCount(0);
        const card = page.getByTestId("event-card");
        await expect(card).toBeVisible({ timeout: 15_000 });
        await expect(card.getByLabel("Title")).toHaveValue(eventTitle, { timeout: 15_000 });
        // On the calendar, not over the page: the document is no longer what is on screen.
        await expect(shown(page).getByTestId("document-view")).toHaveCount(0);
    });

    /**
     * A meeting that was called off, drawn **outside a grid** (§7.9).
     *
     * The grids grey it and strike it through; a chip five characters wide can say no more than that.
     * An embed in a page has room for the word, and needs it — a strike through one line of a
     * paragraph is a font choice until something names it. Asserted through a real shadow root
     * because that is the only place the class and the token both exist.
     */
    test("a cancelled event is drawn as cancelled where it is embedded", async ({ page }) => {
        const stamp = Date.now();
        const calendarTitle = `Diary ${stamp}`;
        const eventTitle = `Called off ${stamp}`;
        await seed(calendarTitle, eventTitle, { status: "CANCELLED" });

        await signIn(page);
        await openFixtures(page, calendarTitle);
        await makePage(page, `Notes ${stamp}`);
        await expandRow(page, calendarTitle);
        await dragIntoTheOpenPage(page, eventTitle);

        const embed = shown(page).getByTestId("event-embed-open").first();
        await expect(embed).toBeVisible({ timeout: 15_000 });
        await expect(embed).toContainText("Cancelled");
        // And it says it to a reader who cannot see the strike, which is the half a class cannot do.
        await expect(embed).toHaveAttribute("aria-label", `Show ${eventTitle} in the calendar (cancelled)`);
        const struck = await embed
            .locator("p")
            .first()
            .evaluate((element) => getComputedStyle(element).textDecorationLine);
        expect(struck, "the title of a cancelled event is struck through").toBe("line-through");
    });
});
