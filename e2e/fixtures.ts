import { putEdge, putNode } from "@note/container-model";
import { encodeBinaryFrame } from "@note/protocol";
import { expect, request as playwrightRequest, type APIRequestContext, type Page } from "@playwright/test";
import { LoroDoc } from "loro-crdt";
import { randomUUID } from "node:crypto";

/**
 * What every spec in this directory needs before it can assert anything: an admin API context, and a
 * place to put the containers it makes.
 *
 * The place is a single top-level directory called `Tests`. The sidebar draws the private root's
 * contents as its top level (Note.md §6.2), so fixtures dropped there are in the developer's face —
 * dozens of them per run, mixed in with real work. Inside one folder they are one row, and
 * `globalSetup` deletes that row at the *start* of a run: a failed run leaves its evidence behind to
 * be looked at, and no run inherits the last one's.
 *
 * ## One account per worker
 *
 * The suite runs its spec files in parallel, and almost everything a spec touches is **per user**:
 * the view groups a test resets, the `Tests` directory it fills, the private root the sidebar draws,
 * the ACL that decides what search returns. On one shared account those are shared, and `resetLayout`
 * alone is fatal — it deletes *every* view group the account has, so one worker's tabs vanish in the
 * middle of another worker's test.
 *
 * So each worker signs in as `e2e-w<n>@note.local`, provisioned by `globalSetup` and reused between
 * runs. `TEST_PARALLEL_INDEX` is set by Playwright in the worker process, so this can be read at
 * import time and every spec keeps signing in the one way it always did.
 */

/** The account `npm run seed:admin` made. Only `globalSetup` uses it, to issue the invites below. */
export const seedEmail = process.env.SEED_ADMIN_EMAIL ?? "admin@note.local";
// `playwright.config.ts` loads `.env` before this is read; the fallbacks are the development defaults.
export const seedPassword = process.env.SEED_ADMIN_PASSWORD ?? "admin";
// `PORT` for the same reason `CLIENT_PORT` exists (playwright.config.ts): a second checkout moves
// its API and must not be tested against the first one's.
export const serverUrl = process.env.SERVER_URL ?? `http://127.0.0.1:${process.env.PORT ?? "8080"}`;

/**
 * Where the plugin bundles are served from, which four files needed and each declared for itself.
 *
 * It has to agree with what is **already installed** in the database, not merely be reachable: the
 * registry keys a plugin by id and refuses a second origin for one (409, "already installed from"),
 * so a suite that installs from 4310 against an instance bootstrapped from 4320 fails on the install
 * rather than on anything it meant to test. `PLUGIN_ORIGIN_PORT` is the same variable
 * `scripts/serve-plugins.mjs` and `plugins:sync` read, which is what keeps the three in step.
 */
export const pluginOrigin = process.env.PLUGIN_ORIGIN ?? `http://127.0.0.1:${process.env.PLUGIN_ORIGIN_PORT ?? "4310"}`;

/** Which worker this process is. Zero outside one — `globalSetup`, or a hand-run script. */
export const workerIndex = Number(process.env.TEST_PARALLEL_INDEX ?? "0");

/**
 * This worker's account. An **admin**, because installing a plugin, issuing a service token and
 * inviting somebody are all things the suite does, and a member account could do none of them.
 */
export const adminEmail = accountEmail(workerIndex);
export const adminPassword = "e2e-worker-password";
export const adminName = accountName(workerIndex);

export function accountEmail(index: number): string {
    return `e2e-w${index}@note.local`;
}

export function accountName(index: number): string {
    return `E2E worker ${index}`;
}

/**
 * The **other** account this worker shares with (ADR 0116).
 *
 * Sharing is the one feature that cannot be tested by one account: a grant is a fact about two of
 * them, and every assertion worth making — who sees what, who may change it, what a recipient's
 * sidebar looks like — needs both ends. So each worker has a partner as well as an admin, and the
 * partner is a **member** rather than an admin, because "an ordinary collaborator" is the case.
 *
 * Per worker, for the reason the admin accounts are: the specs run in parallel and a share is
 * account-wide state. Two workers sharing one partner would be two tests writing one Shared section.
 */
export const partnerEmail = partnerAccountEmail(workerIndex);
export const partnerPassword = "e2e-partner-password";
export const partnerName = partnerAccountName(workerIndex);

export function partnerAccountEmail(index: number): string {
    return `e2e-p${index}@note.local`;
}

export function partnerAccountName(index: number): string {
    return `E2E partner ${index}`;
}

/** Signs the partner in over HTTP, the way {@link adminApi} does for this worker's own account. */
export async function partnerApi(): Promise<Admin> {
    return signInApi(partnerEmail, partnerPassword, "this worker's partner account must be able to log in");
}

/** The one directory the suite owns. Everything a spec creates goes in it. */
export const testsRoot = "Tests";

export interface Admin {
    api: APIRequestContext;
    token: string;
}

/** Signs this worker's account in over HTTP. The caller disposes the context. */
export async function adminApi(): Promise<Admin> {
    return signInApi(adminEmail, adminPassword, "this worker's account must be able to log in");
}

export async function signInApi(email: string, password: string, why: string): Promise<Admin> {
    const api = await playwrightRequest.newContext({ baseURL: serverUrl });
    const response = await api.post("/api/auth/login", { data: { email, password } });
    expect(response.ok(), `${why} (${email} got ${response.status()})`).toBeTruthy();
    const { accessToken } = (await response.json()) as { accessToken: string };
    return { api, token: accessToken };
}

function authorized(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}` };
}

/** The user's private root — the container whose contents the sidebar shows as its top level. */
export async function privateRootId({ api, token }: Admin): Promise<string> {
    const roots = await api.get("/api/containers/roots", { headers: authorized(token) });
    expect(roots.ok(), "the private root must be readable").toBeTruthy();
    return ((await roots.json()) as { id: string }[])[0]!.id;
}

/**
 * The suite's `Tests` directory, made if this is the first spec of the run to ask.
 *
 * Find-or-create rather than create: the specs run in one process against one account, and each of
 * them wants the same folder. `globalSetup` is what makes it new each run.
 */
export async function testsRootId(admin: Admin): Promise<string> {
    const { api, token } = admin;
    const home = await privateRootId(admin);
    const listed = await api.get(`/api/containers/${home}/children`, { headers: authorized(token) });
    expect(listed.ok(), "the top level must be readable").toBeTruthy();
    const existing = ((await listed.json()) as { items: { id: string; title: string }[] }).items.find(
        (item) => item.title === testsRoot
    );
    return existing?.id ?? (await createContainer(admin, home, "directory", testsRoot));
}

/** Creates a container through the API and returns its id. */
export async function createContainer(
    { api, token }: Admin,
    parentId: string,
    type: string,
    title: string,
    /**
     * The type's own fields, for a state that is tedious or impossible to reach by hand — an event
     * that has already been cancelled, an invitation that has already been answered. `config` is plain
     * JSON on the way in, so this is the cheapest way to put a view straight into the case under test.
     */
    config?: Record<string, unknown>
): Promise<string> {
    const created = await api.post("/api/containers", {
        headers: authorized(token),
        data: { type, parentId, title, ...(config ? { config } : {}) }
    });
    expect(created.status(), `creating a ${type} returned ${created.status()}`).toBe(201);
    return ((await created.json()) as { id: string }).id;
}

/** What one `notify` step of {@link notifyingWorkflow} says. */
export interface NotifyStep {
    title: string;
    body?: string;
    icon?: string;
    color?: string;
}

/**
 * Makes a workflow that is a manual trigger wired to one `notify` step per entry, and returns its id.
 *
 * The one way a spec can make a notification (ADR 0167): a notify step is the only emitter, and there
 * is no route to call instead. Nor is there an HTTP write for a workflow's graph — `PUT /crdt` is a
 * plugin service's, for its own types, and `workflow` is the platform's — so the graph goes in the
 * way the canvas puts it in, as a Loro update on the sync socket.
 *
 * The socket's frames apply in order (see `crdt.integration.test.ts`), so the resubscribe after the
 * update is the acknowledgement: its `subscribed` cannot arrive before the update has been applied or
 * refused, and a refusal arrives as a `syncError` first.
 */
export async function notifyingWorkflow(admin: Admin, parentId: string, title: string, steps: NotifyStep[]) {
    const workflowId = await createContainer(admin, parentId, "workflow", title);

    const doc = new LoroDoc();
    putNode(doc, { id: "hand", kind: "trigger", x: 0, y: 0, config: { trigger: "manual" } });
    steps.forEach((step, index) => {
        const id = `tell-${index}`;
        putNode(doc, { id, kind: "notify", x: 240, y: index * 120, config: { bindings: { ...step } } });
        putEdge(doc, { id: randomUUID(), from: "hand", fromPort: "done", to: id, toPort: "after" });
    });
    const update = doc.export({ mode: "update" });

    const socket = new WebSocket(`${serverUrl.replace(/^http/, "ws")}/api/ws`);
    socket.binaryType = "arraybuffer";
    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("the workflow's graph was never acknowledged")), 15_000);
            let subscribed = 0;
            socket.addEventListener("error", () => reject(new Error("socket error")));
            socket.addEventListener("open", () => {
                socket.send(
                    JSON.stringify({
                        channel: "system",
                        type: "hello",
                        accessToken: admin.token,
                        clientId: randomUUID()
                    })
                );
            });
            socket.addEventListener("message", (event: MessageEvent) => {
                if (typeof event.data !== "string") {
                    return;
                }
                const frame = JSON.parse(event.data) as { type?: string; containerId?: string; message?: string };
                if (frame.type === "welcome") {
                    socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId: workflowId }));
                } else if (frame.type === "syncError" || frame.type === "error") {
                    clearTimeout(timer);
                    reject(new Error(`writing the workflow's graph was refused: ${frame.message}`));
                } else if (frame.type === "subscribed" && frame.containerId === workflowId) {
                    subscribed += 1;
                    if (subscribed === 1) {
                        socket.send(
                            encodeBinaryFrame({ channel: "sync", type: "update", containerId: workflowId }, update)
                        );
                        socket.send(JSON.stringify({ channel: "sync", type: "unsubscribe", containerId: workflowId }));
                        socket.send(JSON.stringify({ channel: "sync", type: "subscribe", containerId: workflowId }));
                    } else {
                        clearTimeout(timer);
                        resolve();
                    }
                }
            });
        });
    } finally {
        socket.close();
    }
    return workflowId;
}

/** Runs a workflow by hand, as the Run button does. The run itself is background work; this returns on the 202. */
export async function runWorkflow({ api, token }: Admin, workflowId: string): Promise<void> {
    const started = await api.post(`/api/workflows/${workflowId}/runs`, { headers: authorized(token), data: {} });
    expect(started.status(), `starting the run returned ${started.status()}`).toBe(202);
}

/**
 * Shares a container with somebody, as its owner — the call the sharing dialog makes.
 *
 * Wholesale, like the route: what is passed is the complete list of people the container is shared
 * with, so passing `[]` is how a spec takes a share back.
 */
export async function shareWith(
    { api, token }: Admin,
    containerId: string,
    grants: readonly { subjectId: string; level: "view" | "edit" }[]
): Promise<void> {
    const response = await api.put(`/api/containers/${containerId}/acl`, {
        headers: authorized(token),
        data: { grants: grants.map((grant) => ({ subjectType: "user", ...grant })) }
    });
    expect(response.status(), `sharing returned ${response.status()}: ${await response.text()}`).toBe(204);
}

/**
 * Replaces a container's markdown, as the server writing a full CRDT peer (ADR 0010).
 *
 * The one way a spec can put an **embed** in a document without driving the editor: an embed is
 * `!embed[<id>]` in the source and nothing else (`@note/editor-model`), so this is how a page that
 * quotes a container the reader may not see gets written by somebody who can.
 */
export async function writeMarkdown({ api, token }: Admin, containerId: string, text: string): Promise<void> {
    const response = await api.put(`/api/containers/${containerId}/content`, {
        headers: authorized(token),
        data: { text, mode: "replace" }
    });
    expect(response.ok(), `writing markdown returned ${response.status()}`).toBeTruthy();
}

/** This account's id, which a share has to name. */
export async function userId({ api, token }: Admin): Promise<string> {
    const me = await api.get("/api/auth/me", { headers: authorized(token) });
    expect(me.ok(), "the signed-in account must be readable").toBeTruthy();
    return ((await me.json()) as { id: string }).id;
}

/** What this account has shared and what has been shared with it. */
export async function shares({ api, token }: Admin): Promise<{ byMe: string[]; withMe: { id: string }[] }> {
    const response = await api.get("/api/containers/shares", { headers: authorized(token) });
    expect(response.ok(), "the share overview must be readable").toBeTruthy();
    return (await response.json()) as { byMe: string[]; withMe: { id: string }[] };
}

/**
 * Waits until a container is findable through `/api/search`, and fails the test if it never is.
 *
 * Indexing is a background job with a debounce in front of it, so a container that exists is not yet
 * a container that a search returns. Most specs do not care — the picker and the tree both answer
 * from what they already hold — but a test asserting on something *outside* the folder it is
 * standing in is asserting on the index, and under a loaded machine the job can arrive after the
 * assertion has already run out of patience. Retried rather than slept on, like the extraction wait
 * in `files.spec.ts`.
 */
export async function waitUntilFindable({ api, token }: Admin, query: string, containerId: string): Promise<void> {
    await expect(async () => {
        const response = await api.get(`/api/search?q=${encodeURIComponent(query)}`, {
            headers: authorized(token)
        });
        expect(response.ok()).toBeTruthy();
        const { hits } = (await response.json()) as { hits: { containerId: string }[] };
        expect(hits.map((hit) => hit.containerId)).toContain(containerId);
    }).toPass({ timeout: 30_000, intervals: [250, 500, 1000] });
}

/**
 * Removes every view group this account has, so a test starts from a shell with nothing open.
 *
 * The layout is server-side (Milestone 5) and so outlives the browser context: without this a test
 * signs in to whatever tabs the previous test — or the previous run — left open, and a second mounted
 * instance of the same plugin makes its markers ambiguous rather than wrong.
 */
/**
 * Turns this instance's upstream search on or off, and answers with what it was (ADR 0065).
 *
 * A **singleton**: unlike everything else a spec makes, this cannot hide behind a per-worker account,
 * so a file that changes it changes it for every worker and for whatever development instance the
 * suite is attached to. Only `shell.spec.ts` uses it, it puts the old value back in its `afterAll`,
 * and any second caller has to be written knowing the first one exists.
 */
export async function setUpstreamSearch({ api, token }: Admin, allowed: boolean): Promise<boolean> {
    const before = await api.get("/api/instance/settings", { headers: authorized(token) });
    expect(before.ok(), "the instance settings must be readable").toBeTruthy();
    const was = ((await before.json()) as { upstreamSearch: boolean }).upstreamSearch;
    const changed = await api.patch("/api/instance/settings", {
        headers: authorized(token),
        data: { upstreamSearch: allowed }
    });
    expect(changed.ok(), "an administrator must be able to change the instance settings").toBeTruthy();
    return was;
}

export async function resetLayout({ api, token }: Admin): Promise<void> {
    const listed = await api.get("/api/view-groups", { headers: authorized(token) });
    for (const group of (await listed.json()) as { id: string }[]) {
        await api.delete(`/api/view-groups/${group.id}`, { headers: authorized(token) });
    }
}

/**
 * Reloads the page onto a clean slate: no server workspaces, and none of this browser's own.
 *
 * {@link resetLayout} deletes what the *server* has, and a workspace is not on the server until
 * somebody saves it. Opening tabs makes a `local-…` group that lives only in this browser's
 * `localStorage`, and `load()` in `state/layout.ts` adopts those *before* it asks the server
 * anything — so resetting the server layout and reloading came straight back to the tabs it had just
 * opened.
 *
 * **Clearing the storage and then reloading does not work**, which is the part worth writing down:
 * navigating away fires `pagehide`, the shell flushes its layout on the way out (`flushLayout`), and
 * the keys are written again after the clear and before the new document reads them. So the clear has
 * to happen *inside* the new document, before the app's own scripts run, which is what an init script
 * is. It stays registered for this page, so anything reloading afterwards keeps landing on a clean
 * layout — which is what a caller of this wants anyway.
 *
 * That the old way ever looked like it worked was luck: against `vite dev` the reload usually beat
 * the local write, and against the built shell that 4242 now serves it does not. One of the things
 * running the suite on the real application turned up.
 */
export async function resetWorkspaces(page: Page, admin: Admin): Promise<void> {
    await resetLayout(admin);
    await page.addInitScript(() => {
        for (const key of Object.keys(localStorage)) {
            if (key.startsWith("note.view-groups.") || key.startsWith("note.workspace-drafts.")) {
                localStorage.removeItem(key);
            }
        }
    });
    await page.reload();
    /*
     * **Signed in again before anything navigates.** A page starting up refreshes its session, and
     * the server rotates the refresh token as it answers. A `goto` straight after this reload aborted
     * that request in flight — the server had already rotated the token, the browser threw the reply
     * and its new cookie away, and the next page presented the old token, which the server reads as a
     * stolen one: 401, the cookie cleared, and the test staring at a login screen for twenty seconds.
     * Measured in a trace, 2026-09-21, as the setup failure of the assistant undo test; it is also
     * why `shell.spec.ts`'s other caller of this was flaky. The side rail is what `signIn` waits for.
     */
    await expect(page.getByTestId("side-rail")).toBeVisible({ timeout: 20_000 });
}

/**
 * Scrolls the tree until the row is one that exists.
 *
 * The sidebar is a **virtual list**: only the rows in the window are in the DOM at all, so a row below
 * the fold is not a thing that can be clicked, expanded or asserted to be visible — it has not been
 * made yet. Every helper that reaches for a row by name goes through this first.
 *
 * It bites in this suite far harder than it would a person, because `Tests` is emptied only at the
 * *start* of a run: by the end of a spec file the fixture a test has just created is sixty rows down,
 * where before the whole tree was in the DOM however long it was.
 *
 * Deliberately silent when the row never turns up. Whatever the caller does next — an assertion, a
 * click — reports that better than this could, and with the title it was looking for.
 */
export async function revealRow(page: Page, title: string): Promise<void> {
    const viewport = page
        .locator("[data-slot=scroll-area-viewport]")
        .filter({ has: page.getByTestId("container-tree") })
        .first();
    // **Waits for the tree, rather than shrugging when it is not there yet.** Returning early looks
    // harmless — the caller asserts on the row and would report a better failure than this could —
    // but after `page.reload()` the tree has not mounted, so there is no viewport, so this returns at
    // once and the caller's five-second assertion starts against a page that is still booting. That
    // is one test in the suite and it failed every time the whole file ran.
    await viewport.waitFor({ state: "attached", timeout: 15_000 }).catch(() => undefined);
    if ((await viewport.count()) === 0) {
        return;
    }
    // And for the tree to have *rows in it*, which is not the same as the viewport existing. An empty
    // tree cannot be scrolled, so every step of the sweep below is a no-op against a level that has
    // not arrived yet — and the sweep is the only thing that scrolls, so the caller's assertion then
    // waits ten seconds beside a viewport nothing will move again. A row of some kind is the cheapest
    // proof that the first `children` call has landed.
    await page
        .getByRole("treeitem")
        .first()
        .waitFor({ state: "attached", timeout: 15_000 })
        .catch(() => undefined);
    /*
     * **Scoped to the tree this scrolls.** It used to look for the row anywhere on the page, which is
     * the same name in three places: the favourites and the shared section draw `treeitem` rows too
     * (§6.2). So the moment a test pinned a folder, revealing that folder "succeeded" against the
     * pinned copy — which is always on screen, being in a section of its own above the tree — and the
     * files tree was never scrolled at all. The caller then waited thirty seconds for a row that was
     * below the fold and therefore not in the DOM: `sharing.spec.ts`'s pinning test, whose whole
     * subject is having the same row in two sections, and only in a run long enough for the tree to
     * overflow.
     *
     * Every caller wants the tree's copy — each one goes on to `header(page.getByTestId("container-
     * tree"), …)` or to `expandRow` — so this is the row they mean, not merely the one this can reach.
     */
    const item = page.getByTestId("container-tree").getByRole("treeitem", { name: title, exact: true });
    if ((await item.count()) > 0) {
        return;
    }
    // **From the top, always.** The sweep only goes downwards, so starting whereever the previous
    // test left the viewport means a row *above* that point is found only after reaching the bottom
    // and wrapping — and by the end of a spec file, with sixty-odd fixtures in `Tests`, that is more
    // steps than the loop has. It failed on `Tests` itself, which is a top-level row: the one place
    // the sweep was guaranteed to have scrolled past.
    const toTop = async (): Promise<void> => {
        await viewport.evaluate((node) => {
            node.scrollTop = 0;
        });
        await page.waitForTimeout(120);
    };
    await toTop();
    // Wrapping back to the top on reaching the bottom stays, for the other reason a row goes missing:
    // the level it is in may not have arrived yet, and one sweep cannot tell that from "below the
    // fold". Going round again costs nothing when the row is already in hand.
    for (let step = 0; step < 60; step += 1) {
        if ((await item.count()) > 0) {
            return;
        }
        // Back to the top every so often, not only on reaching the bottom. The sweep is not the only
        // thing moving this viewport — auto-reveal scrolls it to whatever was just opened, and after a
        // reload that happens a beat *after* the jump above, putting the window back in the middle of
        // a long level. One jump loses that race; a jump every dozen steps does not.
        if (step > 0 && step % 12 === 0) {
            await toTop();
            continue;
        }
        const wrapped = await viewport.evaluate((node) => {
            const before = node.scrollTop;
            node.scrollTop = before + node.clientHeight * 0.8;
            if (node.scrollTop === before) {
                node.scrollTop = 0;
                return true;
            }
            return false;
        });
        await page.waitForTimeout(wrapped ? 150 : 60);
    }
}

/**
 * Opens a directory in the sidebar, and leaves it open when it already is.
 *
 * Idempotent because the tree opens itself now: the sidebar follows the tab in front, so a fixture
 * directory that holds what a restored layout is showing is *already* expanded by the time a test
 * gets to it — and a test that clicks the chevron regardless closes it and then waits for a row that
 * has just been hidden. `aria-expanded` is what a `treeitem` publishes for exactly this question.
 */
export async function expandRow(page: Page, title: string): Promise<void> {
    await revealRow(page, title);
    const item = page.getByRole("treeitem", { name: title, exact: true }).first();
    await expect(item).toBeVisible();
    if ((await item.getAttribute("aria-expanded")) !== "true") {
        await item.locator("[data-slot=container-row]").first().getByRole("button").first().click();
        await expect(item).toHaveAttribute("aria-expanded", "true");
    }
}
