import { expect, test, type Page } from "@playwright/test";
import {
    adminApi,
    adminEmail,
    adminPassword,
    createContainer,
    expandRow,
    resetLayout,
    revealRow,
    testsRoot,
    testsRootId,
    writeMarkdown
} from "./fixtures.js";

/**
 * HyLiMo diagrams, in a real browser (ADR 0085).
 *
 * Everything in this feature that can be checked without one already is: the Monarch engine against
 * HyLiMo's own grammar, the relay between the two language servers against a pair of fake workers,
 * the lease that keeps them off a page with no diagram on it, and every starter rendered through the
 * real layout engine. What none of that can answer is whether the pieces meet — whether two module
 * workers actually start under this product's CSP, whether sprotty draws anything inside a shadow
 * root, and whether a box dragged in the picture rewrites the line of code that placed it.
 *
 * That last one is the whole feature. A diagram that renders and cannot be edited graphically is a
 * picture of a program, which is what every other diagram-as-code tool already is.
 */

const source = [
    "classDiagram {",
    '    Zebrafish = class("Zebrafish") {',
    "        public {",
    "            stripes : Int",
    "        }",
    "    } layout {",
    "        pos = apos(0, 0)",
    "    }",
    "}",
    ""
].join("\n");

async function signIn(page: Page): Promise<void> {
    await page.goto("/login");
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByTestId("side-rail")).toBeVisible();
}

/**
 * Opens a container by **clicking its row**: the shell restores its last view group on boot and
 * navigates to whatever tab was active, so an address bar navigation is replaced a moment later.
 */
async function open(page: Page, title: string): Promise<void> {
    await expect(page.getByTestId("container-tree")).toBeVisible();
    // `expandRow` rather than a bare click, which is not idempotent: a treeitem is only the row now
    // that the tree is flat, so clicking one that is already open *shuts* it. It used to be the row
    // plus the box its children sat in, and a click at its centre landed in that box and did nothing.
    await expandRow(page, testsRoot);
    await revealRow(page, title);
    // Scoped to the row rather than to the page's text: with the tree windowed, `revealRow` is what
    // makes the row exist, and a bare `getByText` can just as happily match a tab or a heading that
    // carries the same title.
    await page
        .getByRole("treeitem", { name: title, exact: true })
        .first()
        .locator("[data-slot=container-row]")
        .first()
        .click();
}

/**
 * Picks one of the shapes an empty diagram offers.
 *
 * Every test that types has to do this first: a diagram with nothing in it shows the shapes and *not*
 * the source pane, because an empty editor beside a menu asking which diagram you want is two half
 * answers to the same question.
 */
async function start(page: Page, shape: string): Promise<void> {
    await view(page).getByRole("button", { name: shape }).click();
}

/** The diagram's own view, whichever shadow root it landed in. */
function view(page: Page) {
    return page.getByTestId("hylimo-view").first();
}

/** The SVG the layout engine produced — present only once a language server has rendered. */
function canvas(page: Page) {
    return view(page).locator("svg.hylimo").first();
}

/** The editor's text, read out of CodeMirror rather than out of the CRDT. */
async function editorText(page: Page): Promise<string> {
    // CodeMirror renders leading indentation as non-breaking spaces, which no assertion here
    // means; `innerText` hands them over as U+00A0 and a comparison against a typed string fails.
    return (await view(page).locator(".cm-content").first().innerText()).replace(/\u00a0/g, " ");
}

test.describe("a HyLiMo diagram", () => {
    test.beforeEach(async ({ page }) => {
        await signIn(page);
    });

    test("does not start a language server on a page with no diagram on it", async ({ page }) => {
        // The claim ADR 0085 makes about the common case, checked from the browser's own resource
        // log: the worker chunk is fetched when `new Worker` runs and at no other time, so its
        // absence here is the absence of two interpreters nobody asked for.
        await expect(page.getByTestId("container-tree")).toBeVisible();
        const fetched = await page.evaluate(() =>
            performance.getEntriesByType("resource").some((entry) => entry.name.includes("server-worker"))
        );
        expect(fetched, "no diagram is open, so nothing should have started one").toBe(false);
    });

    test("renders its source, highlights it, and draws the picture", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Zebrafish diagram ${testInfo.workerIndex}`;
        const id = await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await expect(view(page)).toBeVisible();

        // Empty: the pane offers the shapes rather than a blank canvas.
        await expect(view(page).getByRole("button", { name: "Class diagram" })).toBeVisible();
        await view(page).getByRole("button", { name: "Class diagram" }).click();

        // The picture is the language server's answer, so this is also the assertion that two module
        // workers started, registered with each other and laid a diagram out.
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });
        await expect(canvas(page).locator("text").first()).toBeVisible();

        // The grammar, running: `class` is called, so it is a function, and the string beside it is a
        // string. Both are decided structurally — SyncScript has no keywords to match on.
        await expect(view(page).locator(".cm-hyl-function").first()).toBeVisible();
        await expect(view(page).locator(".cm-hyl-string").first()).toBeVisible();

        expect(await editorText(page)).toContain("classDiagram");
        expect(id).toBeTruthy();
    });

    test("redraws as the source is typed", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Typing diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        // The source pane is not shown while the shapes are on offer — an empty document has nothing
        // to look at in either half — so a test that types starts from the blank one.
        await start(page, "Empty diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+a");
        await page.keyboard.insertText(source);

        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });
        await expect(canvas(page).getByText("Zebrafish", { exact: true })).toBeVisible({ timeout: 30_000 });
    });

    test("scrolls a long line sideways under line numbers that stay put", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Scrolling diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Empty diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+a");
        await page.keyboard.insertText(
            `classDiagram {\n${" ".repeat(4)}// ${"a line no pane this narrow will ever hold ".repeat(14)}\n}\n`
        );

        // A wrapped line would be two lines tall, and the indentation guides beside it would point at
        // a line that starts halfway across the pane. Every rendered line is one line tall.
        //
        // Polled rather than read once: the text has just been inserted, and CodeMirror redraws a
        // moment after the browser's own insertion, so a single reading can land on a line that is
        // still being drawn — measured at 0px once, on a loaded machine, and never twice.
        await expect
            .poll(
                () =>
                    view(page)
                        .locator(".cm-line")
                        .evaluateAll((lines) => lines.map((line) => Math.round(line.getBoundingClientRect().height)))
                        .then((heights) =>
                            heights.length > 1 && new Set(heights).size === 1
                                ? "every line is one line tall"
                                : `line heights ${heights.join(", ")}`
                        ),
                { message: "every line is one line tall" }
            )
            .toBe("every line is one line tall");

        const pane = page.getByTestId("hylimo-source-pane").first();
        const viewport = pane.locator("[data-slot='scroll-area-viewport']").first();

        // The product's own scroller is the one that moves, in both directions.
        const room = await viewport.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(room, "the long line has somewhere to scroll to").toBeGreaterThan(0);
        await expect(pane.locator("[data-slot='scroll-area-scrollbar'][data-orientation='horizontal']")).toBeAttached();

        // And the line numbers survive the trip. They are `position: sticky` inside a scroller that
        // has to be as wide as the text for stickiness to reach the far end of it — with the scroller
        // left at the pane's width they slide away after one pane-width of scrolling.
        const offset = await viewport.evaluate((el) => {
            // All the way to the far end, which is the half that fails: sticky reaches only as far as
            // the scroller's own box, so a scroller left at the pane's width lets them go after one
            // pane-width. The line above is long enough that the far end is well past that.
            el.scrollLeft = el.scrollWidth;
            const gutters = el.querySelector(".cm-gutters");
            return Math.round(gutters!.getBoundingClientRect().left - el.getBoundingClientRect().left);
        });
        expect(offset, "the line numbers stay against the left edge of the scrolled pane").toBeLessThanOrEqual(1);
    });

    test("completes from the first letter, and shows the documentation beside the menu", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Completing diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Empty diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+a");
        // A program that parses: HyLiMo computes completions by *running* the source, and answers a
        // document with an unclosed brace with nothing at all.
        await page.keyboard.insertText('classDiagram {\n    Person = class("Person")\n    Robot = \n}\n');
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });

        await page.keyboard.press("Control+Home");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("End");
        await page.keyboard.type("c");

        // **One letter.** The server answers ninety-odd options for it; they used to be filtered out
        // to nothing, because their labels carry HyLiMo's `.` prefix and CodeMirror only matches a
        // one-character query at the start of a label.
        const menu = view(page).locator(".cm-tooltip-autocomplete");
        await expect(menu).toBeVisible({ timeout: 15_000 });
        expect(await menu.locator("li").count(), "one letter is enough to offer something").toBeGreaterThan(0);

        // The documentation panel, which is where most of HyLiMo's help is.
        const panel = view(page).locator(".cm-completionInfo");
        await expect(panel).toBeVisible();
        await expect(panel).toContainText(/\w/);

        // And it is *painted*. It was in the DOM at its full size while two different boxes clipped it
        // away — the menu's own `overflow: hidden`, and the pane's scroller — so its rectangle proves
        // nothing on its own and the pixel is the assertion.
        // And it is *painted*. It was in the DOM at its full size the whole time — the menu's own
        // `overflow: hidden` clipped away a child that is placed at `left: 100%` by construction — so
        // its rectangle proves nothing on its own. What proves it is the picture changing where the
        // panel is: a patch of the diagram beyond the pane's edge, photographed with the panel up and
        // again without it.
        const where = await view(page).evaluate((root) => {
            const box = root.querySelector(".cm-completionInfo")!.getBoundingClientRect();
            const pane = root.querySelector("[data-testid='hylimo-source-pane']")!.getBoundingClientRect();
            return {
                top: Math.round(box.top + 10),
                right: box.right,
                from: Math.round(Math.max(pane.right + 8, box.left + 8))
            };
        });
        expect(where.right - 8, "the panel reaches past the pane, which is what used to clip it").toBeGreaterThan(
            where.from
        );
        const shown = (await page.screenshot({ type: "png" })).toString("base64");

        // Asked for explicitly, it comes back — and taking it away is also how the patch above is
        // measured, so the two questions are answered by the same two keystrokes.
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
        const hidden = (await page.screenshot({ type: "png" })).toString("base64");
        const changed = await page.evaluate(
            async ({ shown, hidden, where }) => {
                const read = async (data: string) => {
                    const image = new Image();
                    image.src = `data:image/png;base64,${data}`;
                    await image.decode();
                    const canvas = document.createElement("canvas");
                    canvas.width = image.width;
                    canvas.height = image.height;
                    const ctx = canvas.getContext("2d")!;
                    ctx.drawImage(image, 0, 0);
                    const scale = image.width / window.innerWidth;
                    return ctx.getImageData(
                        Math.round(where.from * scale),
                        Math.round(where.top * scale),
                        Math.round(120 * scale),
                        Math.round(160 * scale)
                    ).data;
                };
                const a = await read(shown);
                const b = await read(hidden);
                let differing = 0;
                for (let index = 0; index < a.length; index += 4) {
                    if (Math.abs(a[index]! - b[index]!) > 8 || Math.abs(a[index + 2]! - b[index + 2]!) > 8) {
                        differing += 1;
                    }
                }
                return Math.round((differing / (a.length / 4)) * 100);
            },
            { shown, hidden, where }
        );
        // The two pictures differ only where the panel put ink: its background is the popover colour,
        // which in a light theme is the white the diagram already was. A fifth of the patch is text.
        expect(changed, "the panel is painted out there: closing it changes the picture").toBeGreaterThan(5);

        await page.keyboard.press("Control+Space");
        await expect(menu).toBeVisible({ timeout: 15_000 });
    });

    test("draws a selection as tall as its line, and drops the line highlight while there is one", async ({
        page
    }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Selecting diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Empty diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+a");
        await page.keyboard.insertText('classDiagram {\n    Person = class("Person")\n    Robot = class("Robot")\n}\n');
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });

        // A word rather than a line, so that the other places it appears are marked too.
        await view(page).locator(".cm-line").nth(1).locator("span.cm-hyl-function").first().dblclick();

        const selected = await view(page).evaluate((root) => {
            const height = (element: Element | null) =>
                element ? Math.round(element.getBoundingClientRect().height * 10) / 10 : null;
            return {
                // CodeMirror's own rectangles are the height of the *text*: 16px on a 21.8px line.
                selection: height(root.querySelector(".hylimo-selection .cm-selectionBackground")),
                line: height(root.querySelector(".cm-line")),
                match: height(root.querySelector(".cm-selectionMatch")),
                highlighted: root.querySelectorAll(".cm-activeLine").length
            };
        });
        expect(selected.selection, "the selection is drawn").not.toBeNull();
        expect(Math.abs(selected.selection! - selected.line!), "and it is as tall as the line").toBeLessThan(0.5);
        expect(Math.abs(selected.match! - selected.line!), "as is the mark on the same word elsewhere").toBeLessThan(1);
        expect(selected.highlighted, "the current line is not also highlighted under a selection").toBe(0);

        // Collapse it, and the line comes back: two highlights arguing about where you are is the
        // thing being avoided, not the highlight itself.
        await page.keyboard.press("ArrowRight");
        await expect(view(page).locator(".cm-activeLine")).toHaveCount(1);
    });

    test("marks the current line by weight, not with a box or a dimmed guide", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Current line diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Class diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        // Onto a deeply indented line, whose neighbour is at the same depth and not the current one.
        await page.keyboard.press("Control+Home");
        for (let index = 0; index < 4; index += 1) {
            await page.keyboard.press("ArrowDown");
        }
        await page.keyboard.press("End");

        // The number: brighter, and in the same column of colour as every number above it. A tinted
        // cell is a second highlight for what the line's own already says, and it reads as a box
        // around one number — half a shade off the gutter it is in.
        const numbers = await view(page).evaluate((root) => {
            // Any CSS colour, resolved through a canvas — computed styles come back as `oklch()` and
            // `color-mix()` here — and *composited* over what is behind it, because the difference
            // between one number and the next is an alpha rather than a hue.
            const canvas = document.createElement("canvas");
            const ctx = canvas.getContext("2d")!;
            const over = (colour: string, behind?: string) => {
                ctx.clearRect(0, 0, 1, 1);
                if (behind !== undefined) {
                    ctx.fillStyle = behind;
                    ctx.fillRect(0, 0, 1, 1);
                }
                ctx.fillStyle = colour;
                ctx.fillRect(0, 0, 1, 1);
                const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
                return { rgb: `${r},${g},${b}`, alpha: a!, lum: 0.2126 * r! + 0.7152 * g! + 0.0722 * b! };
            };
            const cells = [...root.querySelectorAll(".cm-lineNumbers .cm-gutterElement")].filter(
                (cell) => (cell as HTMLElement).offsetHeight > 0
            );
            const active = cells.find((cell) => cell.classList.contains("cm-activeLineGutter"))!;
            const plain = cells.find((cell) => !cell.classList.contains("cm-activeLineGutter"))!;
            // What is *seen* behind a number: a cell of its own, or the gutter it sits in when the
            // cell paints nothing. One of these two has a background and the other does not, and both
            // must come out the same colour.
            const gutter = getComputedStyle(root.querySelector(".cm-gutters")!).backgroundColor;
            const read = (cell: Element) => {
                const own = getComputedStyle(cell).backgroundColor;
                const behind = over(own).alpha === 0 ? gutter : own;
                return { background: over(behind), colour: over(getComputedStyle(cell).color, behind) };
            };
            return { active: read(active), plain: read(plain) };
        });
        expect(numbers.active.background.rgb, "the current line's number is not in a box").toBe(
            numbers.plain.background.rgb
        );
        const contrast = (cell: { background: { lum: number }; colour: { lum: number } }) =>
            Math.abs(cell.colour.lum - cell.background.lum);
        expect(contrast(numbers.active), "and it is the brighter of the two").toBeGreaterThan(contrast(numbers.plain));

        // The guide: the indentation markers are painted in a pseudo-element that lands *below* every
        // line background unless it is lifted out of there, which left the guide for the level you
        // are actually in paler than the ones either side of it. Sampled rather than asserted from
        // CSS, because what went wrong was the compositing and not the colour.
        const rows = await view(page).evaluate((root) => {
            const lines = [...root.querySelectorAll(".cm-line")];
            const at = lines.findIndex((line) => line.classList.contains("cm-activeLine"));
            const strip = (line: Element) => {
                const box = line.getBoundingClientRect();
                return { y: Math.round(box.top + box.height / 2), x: Math.round(box.left), width: 80 };
            };
            return { active: strip(lines[at]!), neighbour: strip(lines[at - 1]!) };
        });
        const shot = (await page.screenshot({ type: "png" })).toString("base64");
        const guides = await page.evaluate(
            async ({ shot, rows }) => {
                const image = new Image();
                image.src = `data:image/png;base64,${shot}`;
                await image.decode();
                const canvas = document.createElement("canvas");
                canvas.width = image.width;
                canvas.height = image.height;
                const ctx = canvas.getContext("2d")!;
                ctx.drawImage(image, 0, 0);
                // The darkest pixel across the indentation is the guide, whatever is behind it.
                const darkest = (row: { x: number; y: number; width: number }) => {
                    const data = ctx.getImageData(row.x, row.y, row.width, 1).data;
                    let min = Infinity;
                    for (let index = 0; index < row.width; index += 1) {
                        const lum =
                            0.2126 * data[index * 4]! + 0.7152 * data[index * 4 + 1]! + 0.0722 * data[index * 4 + 2]!;
                        min = Math.min(min, lum);
                    }
                    return min;
                };
                return { active: darkest(rows.active), neighbour: darkest(rows.neighbour) };
            },
            { shot, rows }
        );
        expect(
            Math.abs(guides.active - guides.neighbour),
            `the guide is the same guide on the current line, got ${guides.active} against ${guides.neighbour}`
        ).toBeLessThan(4);
    });

    test("starts the line's band at its text, and makes a bracket pair as tall as it", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Bracket diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Class diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        // An indented line whose neighbour is indented too, and whose end is a closing bracket.
        await page.keyboard.press("Control+Home");
        for (let index = 0; index < 4; index += 1) {
            await page.keyboard.press("ArrowDown");
        }
        await page.keyboard.press("End");

        // The pair: `bracketMatching` marks both brackets and leaves the look to a base theme, whose
        // one hard-coded value is a teal on a box the height of the *text*.
        const brackets = await view(page).evaluate((root) => {
            const line = root.querySelector(".cm-line")!.getBoundingClientRect().height;
            return [...root.querySelectorAll(".cm-matchingBracket")].map((mark) => ({
                height: Math.round(mark.getBoundingClientRect().height * 10) / 10,
                line: Math.round(line * 10) / 10,
                background: getComputedStyle(mark).backgroundColor
            }));
        });
        expect(brackets.length, "the caret sits between a pair of brackets").toBe(2);
        for (const mark of brackets) {
            expect(Math.abs(mark.height - mark.line), "each drawn as tall as its line").toBeLessThan(0.5);
            expect(mark.background, "and not in CodeMirror's teal").not.toContain("50, 140, 130");
        }

        // The band: a `.cm-line` is a block as wide as the document and CodeMirror insets its text
        // with a padding on that block, so a background painted on the line begins further left than
        // column 0 — beside the indentation guide, which is drawn *at* it. Two points either side of
        // that inset, read from a screenshot, because what is being asserted is what was painted.
        const spots = await view(page).evaluate((root) => {
            const lines = [...root.querySelectorAll(".cm-line")];
            const at = lines.findIndex((line) => line.classList.contains("cm-activeLine"));
            const box = lines[at]!.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(lines[at]!);
            const text = range.getBoundingClientRect();
            return {
                inset: Math.round(box.left + 2),
                // Three pixels into the first column, which on an indented line is a space and clear
                // of the guide drawn at its edge.
                column: Math.round(text.left + 3),
                gap: Math.round(text.left - box.left),
                y: Math.round(box.top + box.height / 2),
                plain: Math.round(lines[at - 1]!.getBoundingClientRect().top + box.height / 2)
            };
        });
        expect(spots.gap, "the line's text is inset from its own box").toBeGreaterThan(3);
        const painted = (await page.screenshot({ type: "png" })).toString("base64");
        const band = await page.evaluate(
            async ({ painted, spots }) => {
                const image = new Image();
                image.src = `data:image/png;base64,${painted}`;
                await image.decode();
                const canvas = document.createElement("canvas");
                canvas.width = image.width;
                canvas.height = image.height;
                const ctx = canvas.getContext("2d")!;
                ctx.drawImage(image, 0, 0);
                const at = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3).join();
                return {
                    insetOn: at(spots.inset, spots.y),
                    insetOff: at(spots.inset, spots.plain),
                    columnOn: at(spots.column, spots.y),
                    columnOff: at(spots.column, spots.plain)
                };
            },
            { painted, spots }
        );
        expect(band.columnOn, "the current line is tinted from its first column").not.toBe(band.columnOff);
        expect(band.insetOn, "and not before it").toBe(band.insetOff);
    });

    test("hangs a fold arrow on every block, centred on its line", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Folding diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Empty diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+a");
        await page.keyboard.insertText(source);

        // CodeMirror's own markers are characters, and a character sits on the text baseline: the
        // open one lands along the bottom of a cell as tall as the line. These are boxes, so the
        // measurement that matters is whether the box is in the middle of the cell it is in.
        // Not `.first()`: the gutter's first cell is CodeMirror's hidden spacer, a zero-height copy of
        // the widest marker it uses to reserve the column's width.
        const marker = view(page).locator(".cm-foldGutter .cm-hyl-fold:visible").first();
        await expect(marker).toBeVisible();
        const gap = await marker.evaluate((el) => {
            const cell = el.parentElement!.getBoundingClientRect();
            const box = el.getBoundingClientRect();
            return { top: box.top - cell.top, bottom: cell.bottom - box.bottom, cell: cell.width };
        });
        expect(Math.abs(gap.top - gap.bottom), "the arrow is centred on its line").toBeLessThanOrEqual(1);
        expect(gap.cell, "and its target is wide enough to hit without aiming").toBeGreaterThanOrEqual(16);
    });

    test("rewrites the source when an element is dragged in the picture", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Dragged diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Empty diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+a");
        await page.keyboard.insertText(source);
        await expect(canvas(page).getByText("Zebrafish", { exact: true })).toBeVisible({ timeout: 30_000 });
        expect(await editorText(page)).toContain("apos(0, 0)");

        const element = canvas(page).getByText("Zebrafish", { exact: true });
        const box = await element.boundingBox();
        expect(box, "the class has to be on screen to be dragged").toBeTruthy();

        // Sprotty tracks pointer events rather than HTML5 drag-and-drop, and it reads the canvas
        // bounds on the press — a `down` and a `move` in the same frame leave it with nothing in
        // flight. The same shape as the workflow canvas's wire helper, for the same reason.
        await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(60);
        await page.mouse.move(box!.x + box!.width / 2 + 60, box!.y + box!.height / 2 + 40, { steps: 12 });
        await page.waitForTimeout(60);
        await page.mouse.up();

        // The numbers depend on the zoom the canvas settled at, so what is asserted is that the
        // *source* moved — the server worked out a new position and the client wrote it into the
        // text, which is the whole of hybrid live modelling.
        await expect.poll(async () => await editorText(page), { timeout: 15_000 }).not.toContain("apos(0, 0)");
        expect(await editorText(page)).toContain("apos(");
    });

    test("underlines the mistake, and does not throw doing it", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Broken diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();

        /**
         * Both halves of this test are about one line of conversion.
         *
         * Before a source can be laid out at all, the server reports "no diagram returned" over a
         * range that ends at line 2147483647 — the LSP way of saying "to the end of the file", which
         * a client is supposed to clamp. `@codemirror/lsp-client` asks CodeMirror for line
         * 2147483648 instead, and the `RangeError` takes the whole notification down with it: no
         * diagnostic is ever applied, and one exception is thrown per keystroke on a document that
         * does not parse yet — which is every document, while it is being written.
         *
         * So the underline is the assertion and the silence is the assertion. The picture goes on
         * drawing either way, which is why nothing else here notices.
         */
        const thrown: string[] = [];
        page.on("pageerror", (error) => thrown.push(error.message));

        await open(page, title);
        await start(page, "Empty diagram");
        const editor = view(page).locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+a");
        // `clazz` is not a function, and the server says so about the call rather than about the file.
        await page.keyboard.insertText('classDiagram {\n    Person = clazz("Person")\n}\n');

        const underlined = view(page).locator(".cm-lintRange-error").first();
        await expect(underlined).toBeVisible({ timeout: 30_000 });
        await expect(underlined).toHaveText('clazz("Person")');
        expect(thrown, "converting a diagnostic must not throw").toEqual([]);
    });

    /**
     * The one thing about this editor that only shows up in the dark.
     *
     * CodeMirror paints its tooltips from `&light`/`&dark` — its *own* theme flag, not the page's —
     * and this editor sets neither, taking its colours from the shell's custom properties instead.
     * So the light branch always won, and every tooltip was a near-white card: unreadable under a
     * dark theme, with the message present and invisible.
     */
    test.describe("in the dark", () => {
        test.use({ colorScheme: "dark" });

        test("puts a diagnostic on a card you can read", async ({ page }, testInfo) => {
            const admin = await adminApi();
            await resetLayout(admin);
            const parent = await testsRootId(admin);
            const title = `Dark diagram ${testInfo.workerIndex}`;
            await createContainer(admin, parent, "hylimo", title);
            await page.reload();
            await open(page, title);

            await start(page, "Empty diagram");
            const editor = view(page).locator(".cm-content").first();
            await expect(editor).toBeVisible();
            await editor.click();
            await page.keyboard.press("Control+a");
            await page.keyboard.insertText('classDiagram {\n    Person = clazz("Person")\n}\n');
            const underlined = view(page).locator(".cm-lintRange-error").first();
            await expect(underlined).toBeVisible({ timeout: 30_000 });
            await underlined.hover();

            const tooltip = view(page).locator(".cm-tooltip-lint");
            await expect(tooltip).toBeVisible();
            const readable = await tooltip.evaluate((list) => {
                const card = list.closest(".cm-tooltip")!;
                const canvas = document.createElement("canvas");
                const ctx = canvas.getContext("2d")!;
                const lum = (colour: string, behind?: string) => {
                    ctx.clearRect(0, 0, 1, 1);
                    if (behind !== undefined) {
                        ctx.fillStyle = behind;
                        ctx.fillRect(0, 0, 1, 1);
                    }
                    ctx.fillStyle = colour;
                    ctx.fillRect(0, 0, 1, 1);
                    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
                    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
                };
                const background = getComputedStyle(card).backgroundColor;
                return Math.abs(lum(getComputedStyle(list).color, background) - lum(background));
            });
            expect(readable, "the message and the card it is on are not the same colour").toBeGreaterThan(80);
        });
    });

    test("takes the picture away with the text, and offers the shapes again", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Cleared diagram ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "hylimo", title);
        await page.reload();
        await open(page, title);

        await start(page, "Class diagram");
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });

        /**
         * A source that draws nothing is an *error* to the language server — "no diagram returned" —
         * rather than an empty diagram, so it sends no new model and sprotty goes on showing the last
         * one it was given. Select all, delete, and the class that is no longer written anywhere is
         * still on the canvas, behind a card offering to start a diagram.
         */
        await view(page).locator(".cm-content").first().click();
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Delete");

        await expect(canvas(page)).toBeHidden();
        await expect(view(page).getByRole("button", { name: "Class diagram" })).toBeVisible();
        // And the picture comes back, laid out, when there is something to draw again.
        await start(page, "Sequence diagram");
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });
        await expect(canvas(page).getByText("Shop", { exact: true })).toBeVisible({ timeout: 30_000 });
    });

    test("leaves the wheel to the page it is on until it is clicked", async ({ page }, testInfo) => {
        // Two diagrams laid out by a language server that starts with the first of them, and a page
        // long enough to scroll: the default thirty seconds is the layout engine's, not this test's.
        test.setTimeout(120_000);
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Wheeled diagram ${testInfo.workerIndex}`;
        const diagramId = await createContainer(admin, parent, "hylimo", title);
        const pageTitle = `Wheel host ${testInfo.workerIndex}`;
        const pageId = await createContainer(admin, parent, "document", pageTitle);

        await page.reload();
        await open(page, title);
        await start(page, "Class diagram");
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });

        // Enough below the card that the page has somewhere to scroll to, which is the whole question:
        // a diagram in the middle of prose, with a reader coming down the page at it. Only a few lines
        // *above* it, because a document's editor is virtualised — a card twenty paragraphs below the
        // fold is not in the DOM at all, and this would be waiting for an element nothing has made.
        const prose = (word: string, lines: number): string =>
            Array.from({ length: lines }, (_, line) => `${word} line ${line + 1}. Something to scroll past.`).join(
                "\n\n"
            );
        await writeMarkdown(
            admin,
            pageId,
            `# ${pageTitle}\n\n${prose("Above", 4)}\n\n!embed[${diagramId}]\n\n${prose("Below", 40)}\n`
        );

        await open(page, pageTitle);
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });
        const scroller = page
            .locator("[data-slot=scroll-area-viewport]")
            .filter({ has: page.locator(".cm-content") })
            .first();
        const scrollTop = (): Promise<number> => scroller.evaluate((node) => node.scrollTop);
        // The transform on the viewport group is what a zoom moves, and reading it off the drawing
        // means the oracle is sprotty's own answer rather than a screenshot of it.
        const viewport = (): Promise<string> =>
            canvas(page).evaluate((node) => node.querySelector("g")?.getAttribute("transform") ?? "");

        /** Puts the card in the middle of the window, wherever the last gesture left the page. */
        const overTheDiagram = async (): Promise<{ x: number; y: number }> => {
            await canvas(page).evaluate((node) => node.scrollIntoView({ block: "center" }));
            await page.waitForTimeout(400);
            const box = (await canvas(page).boundingBox())!;
            return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        };

        // Nobody has touched it: the wheel is the page's, and the picture is exactly as the page was
        // written with. Without this the diagram swallows the scroll and a reader is stuck at a card
        // as wide as the column.
        const fitted = await viewport();
        let at = await overTheDiagram();
        const before = await scrollTop();
        await page.mouse.move(at.x, at.y);
        await page.mouse.wheel(0, 400);
        await page.waitForTimeout(600);
        expect(await scrollTop(), "the page should have scrolled past the diagram").toBeGreaterThan(before);
        expect(await viewport(), "an unclicked diagram should not have zoomed").toBe(fitted);
        await expect(page.getByTestId("hylimo-wheel-hint")).toBeVisible();

        // Clicked, it takes the gesture — the corner, so that nothing in the drawing is picked up, and
        // the box read *after* the card has been put back in the middle: the wheel above scrolled it,
        // and a click at a stale coordinate lands on the prose, which is this test passing for the
        // wrong reason.
        await overTheDiagram();
        const box = (await canvas(page).boundingBox())!;
        await page.mouse.click(box.x + 10, box.y + 10);
        at = await overTheDiagram();
        const held = await scrollTop();
        await page.mouse.move(at.x, at.y);
        await page.mouse.wheel(0, 400);
        await page.waitForTimeout(800);
        expect(await scrollTop(), "the page should stay put while the diagram has the wheel").toBe(held);
        expect(await viewport(), "a clicked diagram should have zoomed").not.toBe(fitted);
        await expect(page.getByTestId("hylimo-wheel-hint")).toBeHidden();

        // And letting go puts the page's own picture back, rather than leaving somebody else's page
        // showing a diagram zoomed into a corner of itself.
        await page
            .locator(".cm-content")
            .first()
            .click({ position: { x: 40, y: 10 } });
        await expect.poll(viewport, { timeout: 5_000 }).toBe(fitted);
    });

    test("is live where it is embedded, and shows nothing but the picture", async ({ page }, testInfo) => {
        const admin = await adminApi();
        await resetLayout(admin);
        const parent = await testsRootId(admin);
        const title = `Embedded diagram ${testInfo.workerIndex}`;
        const diagramId = await createContainer(admin, parent, "hylimo", title);
        const pageTitle = `Diagram host ${testInfo.workerIndex}`;
        await createContainer(admin, parent, "document", pageTitle);

        // Given something to draw first: an empty diagram offers the shapes instead of a picture, in
        // an embed as much as in a tab, and this test is about the picture.
        await page.reload();
        await open(page, title);
        await start(page, "Class diagram");
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });

        await open(page, pageTitle);
        const editor = page.locator(".cm-content").first();
        await expect(editor).toBeVisible();
        await editor.click();
        await page.keyboard.insertText(`!embed[${diagramId}]\n`);

        // An embed is the diagram itself, not a picture of one: it draws, and it is live under the
        // pointer. What it does not show is the program — nobody reading a page asked for code — so
        // there is no source pane and no button offering one. The editor behind it is mounted all
        // the same, because it is what holds the document open on the language server.
        await expect(view(page)).toBeVisible({ timeout: 30_000 });
        await expect(canvas(page)).toBeVisible({ timeout: 30_000 });
        await expect(view(page).getByTestId("hylimo-source-toggle")).toHaveCount(0);
        await expect(view(page).getByTestId("hylimo-source-pane")).toBeHidden();
    });
});
