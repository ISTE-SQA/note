#!/usr/bin/env node
/**
 * Puts a set of deliberately awkward pages into the development MediaWiki, so the wiki plugin can be
 * looked at against the things real wikitext does rather than against a paragraph of prose.
 *
 * ```
 * docker compose -f infra/docker-compose.test.yaml up -d     # if the targets are not up
 * node scripts/seed-wiki.mjs
 * ```
 *
 * Written through `maintenance/edit.php` in the container rather than over the API, because the wiki
 * is configured for anonymous *read* and nothing else (that is the whole point of §7.8 — Note never
 * writes to it), so there is no writing account for a script on the host to log in as. `edit.php`
 * runs inside, as the maintenance user, and does not care.
 *
 * Idempotent: `edit.php` replaces a page's text, so running it twice leaves the same wiki with one
 * extra revision. That is useful on purpose — the second run is how the update check gets something
 * to notice.
 *
 * The pages are chosen to exercise one thing each of core wikitext (§7.8: core only, extensions are
 * explicitly out of scope):
 *
 * - headings at several depths, which become the document outline;
 * - `'''bold'''`, `''italic'''`, and the five-quote both, which is the rule people get wrong;
 * - internal links, piped links, and links to pages that do not exist (red links);
 * - external links, bare and labelled;
 * - bulleted, numbered and nested lists, and definition lists;
 * - a table with a header row, alignment and a caption, which is where the default output is worst;
 * - `<nowiki>`, `<pre>` and a code block, none of which may be parsed as markup;
 * - a redirect, which must resolve rather than mirror as a one-line page;
 * - templates and categories, which core emits and which must degrade quietly;
 * - `Category:` pages, including one filed inside another, so the mirror has a category graph — a
 *   diamond and a subcategory — rather than a flat list to turn into folders of links, and with prose
 *   on them, because a category is a page as well as a folder and the mirror reads both halves;
 * - a category with **no** `Category:` page (`Undescribed`, which only `Glossary` files itself under),
 *   because that is what most categories on a real wiki are and a category has to open as well
 *   without prose as with it;
 * - a `[[File:…]]`, which must arrive as a file container embedded in the page rather than as a link.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CONTAINER = process.env.SEED_WIKI_CONTAINER ?? "note-test-mediawiki-1";
const HERE = dirname(fileURLToPath(import.meta.url));

/** Runs a command in the wiki container, with optional bytes on stdin. Resolves with its stdout. */
function run(argv, stdin) {
    return new Promise((resolve, reject) => {
        const child = spawn("docker", ["exec", "-i", CONTAINER, ...argv], { stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (code) =>
            code === 0 ? resolve(stdout) : reject(new Error(`${argv.join(" ")} exited ${code}: ${stderr.trim()}`))
        );
        child.stdin.end(stdin ?? "");
    });
}

/**
 * The one picture, so the mirror has a `[[File:…]]` to turn into a file container.
 *
 * Uploads are off in a default MediaWiki, and this turns them on the same way the compose file does
 * on a first boot — appended to `LocalSettings.php`, which is idempotent because the check is for the
 * line already being there. `importImages.php` then does the upload as the maintenance user, for the
 * same reason `edit.php` writes the pages: the wiki has no account Note is allowed to log in as.
 */
async function upload(name, path) {
    await run([
        "bash",
        "-c",
        'grep -q wgEnableUploads /var/www/data/LocalSettings.php || echo "\\$wgEnableUploads = true;" >> /var/www/data/LocalSettings.php'
    ]);
    await run(["bash", "-c", `mkdir -p /tmp/seed && cat > /tmp/seed/${name}`], await readFile(path));

    const importImages = (...extra) =>
        run([
            "php",
            "maintenance/run.php",
            "importImages",
            "--user=Admin",
            "--comment=seeded by scripts/seed-wiki.mjs",
            ...extra,
            "/tmp/seed"
        ]);

    // `--overwrite` so that changing the fixture replaces what is on the wiki. MediaWiki refuses an
    // overwrite that would change nothing, though — a second run with the identical bytes fails at
    // the recordUpload stage and exits 1 — which made this script's one claim, that it is idempotent,
    // false for every run after the first: it threw here and never reached the pages. So a failure is
    // followed by the same import without the flag, which skips a file already there and succeeds.
    // *That* one failing is a real failure and is left to throw.
    await importImages("--overwrite").catch(() => importImages());
}

/** One page written through `maintenance/edit.php`, with its text on stdin. */
function edit(title, text) {
    return new Promise((resolve, reject) => {
        const child = spawn(
            "docker",
            [
                "exec",
                "-i",
                CONTAINER,
                "php",
                "maintenance/run.php",
                "edit",
                "--user=Admin",
                "--summary=seeded by scripts/seed-wiki.mjs",
                "--no-rc",
                title
            ],
            { stdio: ["pipe", "pipe", "pipe"] }
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`edit.php failed for ${title} (exit ${code}): ${stderr.trim()}`));
            }
        });
        child.stdin.end(text);
    });
}

const pages = {
    "Note (software)": `'''Note''' is an internal knowledge platform. It is ''not'' a wiki, though it
mirrors one — see [[Export pipeline]] for how pages leave it again.

== What it is ==

A tree of ''containers''. Every document, mail, chat channel and wiki page is one, which is what
makes them searchable, linkable and embeddable in each other.

=== Containers ===

* Documents, which are CRDT text.
* Directories, which only contain.
* Mirrors of other systems — mail, chat, and this wiki.
** A mirror is '''one-way'''. Note never writes back.
** A mirror is not an archive: it holds what is recent, not everything.

=== What it is not ===

# A replacement for the wiki.
# A place where conflicts are resolved by hand.
# A browser.

== Status ==

The mirror is read-only and will stay that way. See the [https://www.mediawiki.org/wiki/API:Main_page
MediaWiki API documentation] for what it reads, or the [https://example.test/runbook runbook].

A '''''strongly emphasised''''' warning: the update check runs on a timer, so a page edited a moment
ago may be a moment stale here.

[[Category:Software]]
[[Category:Internal]]
[[Category:Platform]]`,

    "Export pipeline": `The '''export pipeline''' turns containers into PDFs.

== Stages ==

; Collect
: Walk the container tree, depth first, and resolve every embed.
; Render
: One browser, one pass, in the render service. Nothing else in the platform owns a browser.
; Paginate
: Page numbers are assigned once, across the whole export, which is why this is a single pass.

== Ordering ==

# Collect
# Render
## Text
## Diagrams
### Excalidraw
### Hylimo
# Paginate

[[File:Export-pipeline.png|thumb|right|400px|One pass, end to end: nothing restarts between stages.]]

== Comparison ==

{| class="wikitable"
|+ Old pipeline against the current one
! Stage !! Old !! Current !! align="right" | Cost
|-
| Collect || per container || whole tree || align="right" | 0.4s
|-
| Render || one browser per container || one browser || align="right" | 2.1s
|-
| Paginate || restarts at every container || continuous || align="right" | 0.0s
|-
| colspan="3" | '''Total''' || align="right" | '''2.5s'''
|}

The old pipeline is described in [[Deployment runbook]] and in [[Retired designs]], which does not
exist yet.

[[Category:Internal]]
[[Category:Platform]]`,

    "Deployment runbook": `Steps for a release. Do not improvise; see [[Note (software)]] first.

== Before ==

* Drain the replica.
* Snapshot. ''Always'' snapshot.
* Announce in [[#Channels|the channels below]].

== Window ==

If step 3 runs past 14:00, '''stop and roll back'''. No exceptions this time.

{| class="wikitable"
! Step !! Owner !! Duration
|-
| Drain || ops || 10m
|-
| Migrate || platform || 40m
|-
| Smoke test || everyone || 15m
|}

== Channels ==

Announce in <code>#deploys</code>, then in <code>#general</code> once it is done.

== Literal text ==

Wikitext that must survive as text, not as markup:

<nowiki>'''this is not bold''' and [[this is not a link]]</nowiki>

<pre>
  $ npm run check
  ✓ 555 tests passed
      indentation preserved
</pre>

----

An escaped table pipe in prose: a | b, and an apostrophe's apostrophe.

[[Category:Internal]]`,

    Glossary: `== Terms ==

; Container
: The unit of everything. Has an ACL, a URL, a place in the tree.
; Mirror
: A local, read-only copy of somebody else's system.
; CRDT
: What makes two people typing in one document converge without anybody being asked about it.
; Red link
: A link to a page that does not exist, like [[Retired designs]].

== See also ==

* [[Note (software)]]
* [[Export pipeline]]
* [[Deployment runbook]]
* [[Wiki]] — a redirect, which the mirror must follow rather than store.

[[Category:Internal]]
[[Category:Undescribed]]`,

    Wiki: `#REDIRECT [[Note (software)]]`,

    /**
     * The `Category:` pages themselves, which are pages: **a category has content too.**
     *
     * A category exists on a wiki as soon as a page names it, so `Internal` and `Software` were
     * already categories before any of these were written — what a `Category:` page adds is the
     * description, and the ability to file the category itself somewhere. `Platform` is filed inside
     * `Software`, which gives the mirror a subcategory to link; `Note (software)` is in all three,
     * which gives it a page that cannot live in one folder.
     *
     * They are deliberately not one line each. The mirror translates a category's page with the same
     * parser it uses for an article and the view renders it with the same renderer, so these have to
     * exercise the same list the articles above do — headings, lists, a link that resolves to a
     * mirrored page, one that does not, and a link to a sibling category — with the members drawn
     * underneath. `Undescribed` is the control: a category nobody wrote a page for, which on a real
     * wiki is most of them, and which has to open and read sensibly with nothing but its members.
     */
    "Category:Internal": `Pages that describe '''how this team works''', rather than what the software
does. Not secret — this wiki is readable by everyone — just uninteresting outside the group.

== What belongs here ==

* Runbooks, checklists and postmortems.
* Anything whose audience is the team rather than a user.
* Not [[:Category:Platform|the platform pages]], which describe the system itself.

== Where to start ==

# [[Deployment runbook]] — read this one before a release.
# [[Glossary]] — the words the rest of the wiki assumes.
# [[Retired designs]] — not written yet, and linked anyway.`,

    "Category:Software": `Everything about the products themselves: what they are for, what they
promise, and what they refuse to do.

The subcategories are the interesting part of this one. See [[:Category:Platform]] for the parts that
are infrastructure rather than product, and [[Note (software)]] for the thing all of it is about.`,

    "Category:Platform": `The parts of the system nobody uses directly: storage, the render service,
the [[Export pipeline|export pipeline]].

; Rule of thumb
: If a person can open it, it is a product page and belongs in [[:Category:Software]] instead.

[[Category:Software]]`
};

async function main() {
    // Before the pages, so that the first mirror pass over `Export pipeline` finds the picture it
    // embeds rather than a red link it would have to be re-run to resolve.
    await upload("Export-pipeline.png", join(HERE, "fixtures", "export-pipeline.png"));
    console.log("uploaded: Export-pipeline.png");

    let written = 0;
    for (const [title, text] of Object.entries(pages)) {
        await edit(title, text);
        written += 1;
        console.log(`wrote: ${title}`);
    }
    console.log(`\n${written} pages written to the wiki in ${CONTAINER}.`);
    console.log("Browse them at http://localhost:8082/ — the mirror picks them up on its next pass.");
}

await main();
