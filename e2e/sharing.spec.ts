import { expect, test, type Locator, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    expandRow,
    partnerApi,
    partnerName,
    privateRootId,
    resetLayout,
    revealRow,
    shareWith,
    shares,
    testsRoot,
    testsRootId,
    userId,
    writeMarkdown,
    type Admin
} from "./fixtures.js";

/**
 * Sharing in the browser (ADR 0116): the Shared section, the marks in the tree, the dialog, and the
 * three rules that are easiest to break by accident — a recipient cannot re-share, what a
 * collaborator makes in a shared folder belongs to the folder's owner, and dragging somebody else's
 * container into your own tree leaves a **link** rather than moving it.
 *
 * It is the one spec in the suite with two accounts. `e2e-p<n>@note.local` is this worker's partner
 * (`fixtures.ts`), a member rather than an admin, because an ordinary collaborator is the case: an
 * administrator passing a check by being one would prove nothing about a grant.
 *
 * Everything the partner shares lives in **their** tree, which is why `globalSetup` clears their top
 * level too — nothing here could be tidied from the worker's side.
 */

let worker: Admin;
let partner: Admin;
let workerId: string;
let partnerId: string;

/**
 * Unique per worker *and* per fixture, because a title is what every locator here reaches for and
 * `getByRole(… { exact: true })` is a strict locator: two folders of one name is a failure with a
 * confusing message rather than a test that picks one.
 */
const suffix = process.env.TEST_PARALLEL_INDEX ?? "0";
const prefix = `Quillbrook ${suffix}`;

test.beforeAll(async () => {
    worker = await adminApi();
    partner = await partnerApi();
    workerId = await userId(worker);
    partnerId = await userId(partner);
});

test.afterAll(async () => {
    // The worker's own fixtures go with `globalSetup`'s sweep of its top level; the partner's are in
    // *their* tree, and the grants reaching into this account go with them.
    const theirRoot = await privateRootId(partner);
    const listed = await partner.api.get(`/api/containers/${theirRoot}/children`, {
        headers: { authorization: `Bearer ${partner.token}` }
    });
    for (const item of ((await listed.json()) as { items: { id: string; title: string }[] }).items) {
        if (item.title.startsWith(prefix)) {
            await partner.api.delete(`/api/containers/${item.id}`, {
                headers: { authorization: `Bearer ${partner.token}` }
            });
        }
    }
    await worker.api.dispose();
    await partner.api.dispose();
});

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

/** A folder of the partner's, with a page in it, shared with this worker at the level given. */
async function sharedWithMe(
    name: string,
    level: "view" | "edit"
): Promise<{ folder: string; folderTitle: string; pageId: string; pageTitle: string }> {
    const folderTitle = `${prefix} ${name}`;
    const pageTitle = `${folderTitle} agenda`;
    const theirRoot = await privateRootId(partner);
    const folder = await createContainer(partner, theirRoot, "directory", folderTitle);
    const pageId = await createContainer(partner, folder, "document", pageTitle);
    await shareWith(partner, folder, [{ subjectId: workerId, level }]);
    return { folder, folderTitle, pageId, pageTitle };
}

/** The one-line header of a row, which is what carries the chevron, the marks and the menu. */
function header(scope: Locator, title: string): Locator {
    return scope.getByRole("treeitem", { name: title, exact: true }).locator("[data-slot=container-row]").first();
}

test.describe("what somebody shared with me", () => {
    test("appears under their name, and opens like any other folder", async ({ page }) => {
        const { folderTitle, pageTitle } = await sharedWithMe("plans", "edit");
        await resetLayout(worker);
        await signIn(page);

        const section = page.getByTestId("shared-section");
        // Grouped by the person who shared it — a heading, not a folder: there is no container behind
        // this row, which is why it is found by its own testid rather than as a `treeitem` name.
        await expect(section.getByTestId("shared-owner").filter({ hasText: partnerName })).toBeVisible();

        const folderRow = section.getByRole("treeitem", { name: folderTitle, exact: true });
        await expect(folderRow).toBeVisible();

        // And it is a real tree: expanding fetches the level underneath, in somebody else's account.
        await header(section, folderTitle).getByRole("button").first().click();
        await expect(section.getByRole("treeitem", { name: pageTitle, exact: true })).toBeVisible();
    });

    test("says who shared it and offers no way to change it", async ({ page }) => {
        const { folder, folderTitle } = await sharedWithMe("reading", "view");
        await resetLayout(worker);
        await signIn(page);

        const section = page.getByTestId("shared-section");
        await expect(section.getByRole("treeitem", { name: folderTitle, exact: true })).toBeVisible();
        await header(section, folderTitle).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Sharing…" }).click();

        const dialog = page.getByTestId("share-dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText(`Shared by ${partnerName}`);
        // The two controls an owner has and a recipient does not: the picker, and the Save.
        await expect(dialog.getByTestId("share-search")).toHaveCount(0);
        await expect(dialog.getByTestId("share-save")).toHaveCount(0);
        // The one write they do have.
        await expect(dialog.getByTestId("share-leave")).toBeVisible();
        await page.keyboard.press("Escape");

        // A grant is access, not authority: the recipient cannot pass it on, whatever a dialog might
        // have let them press. Asked of the platform, because that is where the rule lives.
        const passedOn = await worker.api.put(`/api/containers/${folder}/acl`, {
            headers: { authorization: `Bearer ${worker.token}` },
            data: { grants: [{ subjectType: "user", subjectId: workerId, level: "edit" }] }
        });
        expect(passedOn.status()).toBe(403);
    });

    test("is dragged into my own tree as a link, never as a move", async ({ page }) => {
        const { folder, folderTitle } = await sharedWithMe("drag", "edit");
        await resetLayout(worker);
        await signIn(page);

        const section = page.getByTestId("shared-section");
        await expect(section.getByRole("treeitem", { name: folderTitle, exact: true })).toBeVisible();

        // Onto the empty space at the bottom of the files tree, which *is* the top level (§6.2) —
        // the middle of that element is very likely a row, and dropping on a row means that row.
        const tree = page.getByTestId("container-tree");
        // The tree has loaded this account's own root before anything is dropped on it: until then
        // `homeContainer` is undefined, the drop handler has nowhere to file a link and ignores the
        // drop, and the tree stays empty. Under the whole suite's load the drag used to win that race.
        // A row or the empty-level line is drawn only once `topLevelPending` is false, which needs
        // the root.
        await expect(tree.getByRole("treeitem").first().or(tree.getByText("Nothing here yet"))).toBeVisible();
        const box = (await tree.boundingBox())!;
        await header(section, folderTitle).dragTo(tree, {
            targetPosition: { x: 20, y: box.height - 12 }
        });

        const linkRow = tree.getByRole("treeitem", { name: folderTitle, exact: true }).first();
        await expect(linkRow).toBeVisible();
        await expect(linkRow.getByTestId("container-link-badge").first()).toBeVisible();

        // And the container itself has not moved, which is the half a screenshot cannot show.
        const stillTheirs = await partner.api.get(`/api/containers/${folder}`, {
            headers: { authorization: `Bearer ${partner.token}` }
        });
        expect(stillTheirs.ok()).toBeTruthy();
        expect(((await stillTheirs.json()) as { ownerId: string }).ownerId).toBe(partnerId);
    });

    /**
     * §3.3, which is the one rule in this feature that is a disclosure rather than a permission: an
     * embed pointing at something the reader may not see shows a placeholder and **never leaks the
     * title**. A shared page quoting a private one is the ordinary way to arrive there — the writer
     * shared the folder the page is in and not the thing it quotes — and the reader must be told what
     * happened rather than shown a hole, an error card, or the name.
     */
    /**
     * **A document shared at `view` is read, not edited — and reading it must show the words.**
     *
     * It did not. `DocumentView` decides what to draw from "is this editable" and decided what to
     * *fetch* from "is this a tab", and the two agree for every document you own and disagree for
     * exactly one case: somebody else's page, in a tab, at `view`. The markdown view was drawn with a
     * source nothing had filled, so the first thing anybody saw of a read-only share was an empty
     * pane — no editor, no text, no message.
     */
    test("renders a document shared read-only, rather than an empty pane", async ({ page }) => {
        const { folderTitle, pageTitle, pageId } = await sharedWithMe("reading-only", "view");
        const words = `${prefix} words in a read-only page`;
        await writeMarkdown(partner, pageId, `# ${pageTitle}\n\n${words}\n`);

        await resetLayout(worker);
        await signIn(page);
        const section = page.getByTestId("shared-section");
        await expect(section.getByRole("treeitem", { name: folderTitle, exact: true })).toBeVisible();
        await header(section, folderTitle).getByRole("button").first().click();
        await header(section, pageTitle).click();

        // The text, and no editor: `view` is a reading grant, so what is drawn is the projection.
        await expect(page.getByText(words, { exact: false }).first()).toBeVisible();
        await expect(page.locator(".cm-content")).toHaveCount(0);
    });

    test("draws a placeholder where a page quotes something that was not shared", async ({ page }) => {
        const { folderTitle, pageTitle, pageId } = await sharedWithMe("quoting", "edit");
        const theirRoot = await privateRootId(partner);
        const secretTitle = `${prefix} not for you`;
        const secret = await createContainer(partner, theirRoot, "document", secretTitle);
        await writeMarkdown(partner, secret, "Nobody else should read this.");
        // An embed is `!embed[<id>]` in the source and nothing else (`@note/editor-model`), so the
        // page can be written from the API rather than driven through the editor.
        await writeMarkdown(
            partner,
            pageId,
            `Quoting:\n\n!embed[${secret}]\n\nAnd naming it:\n\n!embed[${secret}]{mode=link}\n`
        );

        await resetLayout(worker);
        await signIn(page);
        const section = page.getByTestId("shared-section");
        await expect(section.getByRole("treeitem", { name: folderTitle, exact: true })).toBeVisible();
        await header(section, folderTitle).getByRole("button").first().click();
        await header(section, pageTitle).click();

        await expect(page.getByTestId("embed-denied")).toContainText("This is not shared with you");
        // A page draws a `{mode=link}` reference as a link rather than the shell's badge since ADR 0159
        // (`plugins/document/src/lib/references.ts`), and one it may not follow says so in place of a
        // title.
        await expect(page.getByTestId("document-reference-link")).toHaveText("a container you cannot open");
        // The title is what must not be anywhere on screen, in either placeholder. `getByText`
        // rather than a look at `body.innerText`: both placeholders are inside shadow roots, which a
        // text search over the document cannot see into and would therefore always pass.
        await expect(page.getByText(secretTitle, { exact: false })).toHaveCount(0);
    });
});

test.describe("sharing something of mine", () => {
    test("from the row's own menu, and taking it back the same way", async ({ page }) => {
        const title = `${prefix} outbox`;
        const tests = await testsRootId(worker);
        const folder = await createContainer(worker, tests, "directory", title);
        await resetLayout(worker);
        await signIn(page);

        // Inside `Tests`, so the level has to be open before the row exists at all: the sidebar is a
        // virtual list, and a row in a collapsed folder is not in the DOM to be right-clicked.
        await expandRow(page, testsRoot);
        await revealRow(page, title);
        const row = header(page.getByTestId("container-tree"), title);
        await row.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Share…" }).click();

        const dialog = page.getByTestId("share-dialog");
        await expect(dialog).toBeVisible();
        await dialog.getByTestId("share-search").fill(partnerName);
        await dialog.getByTestId("share-matches").locator(`[data-user-id="${partnerId}"]`).click();
        await dialog.getByTestId("share-save").click();
        await expect(dialog).toHaveCount(0);

        // The mark on the row is the visible half…
        await expect(row.getByTestId("shared-by-me-badge")).toBeVisible();
        // …and the partner being able to read it is the half that matters.
        const theirs = await partner.api.get(`/api/containers/${folder}`, {
            headers: { authorization: `Bearer ${partner.token}` }
        });
        expect(theirs.ok()).toBeTruthy();

        // Taking it back is the same dialog: the list is replaced by whatever is in it when Save is
        // pressed, so removing the one row is how a share ends.
        await row.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Share…" }).click();
        await expect(dialog).toBeVisible();
        await dialog.getByTestId(`share-remove-${partnerId}`).click();
        await dialog.getByTestId("share-save").click();
        await expect(dialog).toHaveCount(0);
        await expect(row.getByTestId("shared-by-me-badge")).toHaveCount(0);

        const gone = await partner.api.get(`/api/containers/${folder}`, {
            headers: { authorization: `Bearer ${partner.token}` }
        });
        expect(gone.status()).toBe(404);
    });

    /**
     * The one row in the tree that has no Share of its own (ADR 0116).
     *
     * A section's text is a range of its document's, so a grant on it would let somebody through to a
     * page they still cannot open — a share that looks like it worked and shows nothing. The platform
     * refuses the write (`projection.integration.test.ts`); this is the half a person meets, which is
     * that the item is not there to try, one row below a document where it is.
     */
    test("does not offer to share a part of a document", async ({ page }) => {
        const title = `${prefix} outline`;
        const tests = await testsRootId(worker);
        const document = await createContainer(worker, tests, "document", title);
        // Two headings: a single leading one is the document's own title and makes no section.
        await writeMarkdown(worker, document, "# First part\nsomething\n# Second part\nsomething\n");
        await resetLayout(worker);
        await signIn(page);

        await expandRow(page, testsRoot);
        await revealRow(page, title);
        const tree = page.getByTestId("container-tree");

        // The document itself shares like anything else…
        await header(tree, title).click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Share…" })).toBeVisible();
        await page.keyboard.press("Escape");

        // …and the section under it does not, because there is nothing there to give.
        await expandRow(page, title);
        await revealRow(page, "First part");
        await header(tree, "First part").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Add to favourites" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: /Shar/ })).toHaveCount(0);
        await page.keyboard.press("Escape");
    });

    test("keeps the owner the owner of what a collaborator makes inside it", async () => {
        const tests = await testsRootId(worker);
        const folder = await createContainer(worker, tests, "directory", `${prefix} inbox`);
        await shareWith(worker, folder, [{ subjectId: partnerId, level: "edit" }]);
        expect((await shares(worker)).byMe).toContain(folder);

        // The partner creates in it, which is exactly what `edit` is for…
        const made = await createContainer(partner, folder, "document", `${prefix} left behind`);
        const asOwner = await worker.api.get(`/api/containers/${made}`, {
            headers: { authorization: `Bearer ${worker.token}` }
        });
        expect(asOwner.ok()).toBeTruthy();
        // …and what they made belongs to the tree, so its owner is still admin on it.
        const dto = (await asOwner.json()) as { ownerId: string; permission: string };
        expect(dto.ownerId).toBe(workerId);
        expect(dto.permission).toBe("admin");

        // Nor can they carry it home: ownership does not move, so the move is refused outright.
        const theirRoot = await privateRootId(partner);
        const carried = await partner.api.post(`/api/containers/${made}/move`, {
            headers: { authorization: `Bearer ${partner.token}` },
            data: { parentId: theirRoot }
        });
        expect(carried.status()).toBe(403);

        await shareWith(worker, folder, []);
        expect((await shares(worker)).byMe).not.toContain(folder);
    });
});

test.describe("the sidebar's sections", () => {
    test("pins a container by dragging it into the favourites, and opens it there alone", async ({ page }) => {
        /*
         * **A folder of this test's own, with exactly one thing in it**, rather than `Tests` itself.
         *
         * It used to pin `Tests`, which is fine when `Tests` holds the one child this makes — and
         * `Tests` is where every fixture in the run goes, so by the time a full suite reaches this
         * file it holds dozens. Expanding a favourite draws its children *inside the section*, so the
         * pinned row underneath was pushed past the bottom of it, and the favourites are a virtual
         * list like the tree: the row was not below the fold, it was absent. Two assertions here were
         * really assertions about how many fixtures had happened to be made before them.
         *
         * A row with nothing in it draws no chevron (§6.2), and this test is about the chevron, so the
         * folder gets one child and no more.
         */
        const parentTitle = `${prefix} pinned parent`;
        const inside = `${prefix} pinned child`;
        const parentId = await createContainer(worker, await testsRootId(worker), "directory", parentTitle);
        await createContainer(worker, parentId, "directory", inside);
        await resetLayout(worker);
        await signIn(page);

        await expandRow(page, testsRoot);
        await revealRow(page, parentTitle);
        const tree = page.getByTestId("container-tree");
        const treeRow = tree.getByRole("treeitem", { name: parentTitle, exact: true }).first();
        await expect(treeRow).toHaveAttribute("aria-expanded", "false");

        // **The first one comes off the menu, because the section is not drawn until there is one.**
        // That is the bargain the "no empty sections" rule makes: the drop target for pinning exists
        // once there is something pinned. So this pins the folder from its row, and then drags a
        // second container in — which is the gesture under test, and the one that needs a section to
        // land on.
        await header(tree, parentTitle).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Add to favourites" }).click();

        const favourites = page.getByTestId("favourites");
        const pinned = favourites.getByRole("treeitem", { name: parentTitle, exact: true }).first();
        await expect(pinned).toBeVisible();

        // Revealed again before every reach into the tree: pinning puts a section above it, which
        // takes height off it, and a row that no longer fits is not in the DOM at all.
        await revealRow(page, parentTitle);
        await header(tree, parentTitle).getByRole("button").first().click();
        // Onto the **bottom quarter** of the row already pinned, which is where "put it after this
        // one" lives (§6.4): a favourite's order is a per-person setting, so the boundary between two
        // of them is the one place in the sidebar where a drop moves nothing in any tree. The middle
        // of the row would be an ordinary move into the folder, which is where this already is.
        await revealRow(page, inside);
        await header(tree, inside).dragTo(header(favourites, parentTitle), { targetPosition: { x: 40, y: 29 } });
        await expect(favourites.getByRole("treeitem", { name: inside, exact: true }).first()).toBeVisible();
        // Expanding the folder in the tree to reach the row is not what this test is about, so it is
        // put back before the assertion that matters.
        await revealRow(page, parentTitle);
        await header(tree, parentTitle).getByRole("button").first().click();
        await expect(treeRow).toHaveAttribute("aria-expanded", "false");

        // A favourite is a tree row now: it opens, and what is inside it arrives. And it opens *only
        // here* — being open belongs to the row, so the same folder in the files tree below is left
        // exactly as it was, which is the whole reason the expansion set is keyed by row.
        await header(favourites, parentTitle).getByRole("button").first().click();
        await expect(pinned).toHaveAttribute("aria-expanded", "true");
        await expect(favourites.getByRole("treeitem", { name: inside, exact: true }).first()).toBeVisible();
        await expect(treeRow).toHaveAttribute("aria-expanded", "false");
    });

    test("collapses a section from its header and remembers it across a reload", async ({ page }) => {
        // The section is only drawn when there is something in it, so there has to be something.
        const { folderTitle } = await sharedWithMe("collapse", "view");
        await resetLayout(worker);
        await signIn(page);

        const shared = page.getByTestId("shared-section");
        await expect(shared.getByRole("treeitem", { name: folderTitle, exact: true })).toBeVisible();
        await expect(shared).not.toHaveAttribute("data-collapsed", "true");
        await shared.getByRole("button").first().click();
        await expect(shared).toHaveAttribute("data-collapsed", "true");
        // The divider goes with it: there is no longer a height to drag.
        await expect(page.getByTestId("shared-resizer")).toHaveCount(0);

        await page.reload();
        await expect(page.getByTestId("shared-section")).toHaveAttribute("data-collapsed", "true");
    });
});
