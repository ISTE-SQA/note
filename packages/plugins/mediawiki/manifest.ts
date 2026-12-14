import type { PluginManifestInput } from "@note/protocol";

/**
 * MediaWiki: an internal wiki the user adds, and its pages, mirrored for reading.
 *
 * The third integration and the shape is by now familiar (ADR 0010) — a site is an account container
 * with a `configSchema` and a secret, a page is a mirrored container nobody creates by hand, and a
 * page's content is declared `document@1` so the platform can search it, the agent can read it and a
 * document can embed it without this plugin running.
 *
 * **It is read-only, and that is a design decision rather than an unfinished half.** This is a
 * mirror of an internal wiki, and the wiki stays the place where wiki pages are written. There is no
 * write path anywhere in this plugin: no edit action, no `save` RPC, no capability that mutates, and
 * the credential is optional because a wiki that allows anonymous read needs none. What a reader
 * cannot do, a bug cannot do either.
 *
 * **Signing in is a choice, and "no" is one of the choices** (ADR 0010). The site says *how* it
 * authenticates and is then asked only for what that method needs; the methods that exist are the
 * ones a wiki actually accepts from a program. A wiki behind SSO — PluggableAuth, Shibboleth, OIDC —
 * has no password this can send, and its way in is a bot password, which is why that one is spelled
 * out in the field's own description rather than left to be discovered.
 *
 * **Nothing bulk-loads by itself** (ADR 0023). Adding a site fetches the page *list* — ids, titles
 * and revision ids, no text — and makes a row per page; a page is read when somebody opens it, and
 * kept up to date only from then on. A company wiki has tens of thousands of pages and this is a
 * mirror, not a fork.
 *
 * **Opening a page asks the wiki about that page**, which is the other half of the same sentence: one
 * small request for its current revision id, and a fetch only if it moved. The five-minute pass sweeps
 * the window for pages nobody has open; this is what makes the page in front of somebody the wiki's
 * current one rather than the last sweep's.
 *
 * **Wanting all of it is a menu item.** The two `fetch…` actions below are the way to say "keep this
 * whole wiki here", which is a real thing to want — the agent can only read what is mirrored — and
 * they are the only paths in the plugin that ask for everything. They run in the background, pace
 * themselves, and stop when told.
 *
 * The **All** in the settings below is the other half of that sentence and not the same one: it
 * widens the *listing* — which pages exist in the tree at all — and fetches no text by itself. The
 * whole wiki, text included, is still All plus one of those actions.
 */
export const manifest = {
    id: "dev.note.mediawiki",
    name: "MediaWiki",
    description: "Internal MediaWiki sites, mirrored into the tree as readable pages.",
    icon: "book-open",
    backend: {
        events: ["container.changed"]
    },
    /**
     * Reading a wiki that is only half here (ADR 0057).
     *
     * The fact worth a page is the one this manifest states twice without ever putting the two halves
     * together: `refresh` mirrors the page **list** and no text, and `fetchAllPages` — which mirrors
     * the text — is `confirm`. So the ordinary state of a connected wiki is thousands of pages in the
     * tree with nothing in them, and a search that finds a title and no words. That reads exactly like
     * a broken mirror, and it is the mirror working as designed.
     */
    skills: [
        {
            id: "read-a-wiki-page",
            name: "Read a wiki page",
            description: "Finding something on a connected wiki when the page is in the tree and its text is not.",
            when: { containerTypes: ["mediawiki-site", "mediawiki-page"] },
            body: `# Reading a connected wiki

A wiki is mirrored in two stages, and the ordinary state is halfway through.

The **page list** arrives on its own, every few minutes: titles, ids, revisions, **no text**. So the
tree holds every page and \`search_containers\` matches only titles, and a page you open may be empty.
That is not a broken mirror. The text is fetched on request.

What to do, in order:

1. \`search_containers\` with \`type: ["mediawiki-page"]\`. If a title matches and the body is empty,
   the page is listed and not yet fetched.
2. \`search_upstream\` on the **site** container asks the wiki itself, which searches the full text of
   everything — including pages nobody here has ever fetched.
3. \`mirror_upstream\` with the hit's locator copies that one page here, and then \`read_container\`
   reads it. Both are pulls and both count against this turn's budget, so fetch the page you need
   rather than a shortlist.

Do not offer to mirror the whole wiki. \`fetchAllPages\` and \`fetchEverything\` exist as actions on the
site and both stop to ask, because "the whole wiki, with pictures" is megabytes and minutes. If
somebody genuinely wants that, tell them the action is in the site's menu.

You read a wiki and never write to one. There is no edit, no talk-page reply, no upload — not in any
mode, and not through any action here.`
        }
    ],
    containerTypes: [
        {
            type: "mediawiki-site",
            name: "MediaWiki site",
            icon: "book-open",
            creatableIn: ["directory"],
            contains: ["mediawiki-page", "mediawiki-media", "mediawiki-categories"],
            // Not `structural`, as `mediawiki-category` is not: a click opens the site onto the wiki's
            // main page, the way the wiki itself opens, and the chevron expands the pages beside it.
            // The mirror records which row that is (`mainPageId`) on every listing pass.
            structural: false,
            referencable: true,
            copyable: false,
            requiresConfiguration: true,
            configSchema: {
                type: "object",
                // Every credential is listed, and the dialog asks for the ones the chosen method
                // shows (ADR 0010) — a hidden field is neither drawn nor required.
                required: ["url", "auth", "username", "password", "token"],
                properties: {
                    url: {
                        type: "string",
                        title: "Wiki URL",
                        description:
                            "The wiki's address — https://wiki.example.com, or any page on it. The " +
                            "API is found from there."
                    },
                    /**
                     * How this site signs in, and therefore which of the boxes below it asks for
                     * (ADR 0010). `none` is first and is the default, because a wiki that lets its
                     * readers read is the common case and should cost nobody a decision.
                     */
                    auth: {
                        type: "string",
                        title: "Sign-in",
                        enum: ["none", "botPassword", "password", "oauth2"],
                        default: "none",
                        "x-note-enum-labels": {
                            none: "None — the wiki allows reading without signing in",
                            botPassword: "Bot password",
                            password: "Wiki account password",
                            oauth2: "OAuth 2 access token"
                        },
                        description:
                            "A wiki behind a university or company login can usually only be read " +
                            "with a bot password: make one at Special:BotPasswords on the wiki, " +
                            "grant it Basic rights, and paste both halves below."
                    },
                    username: {
                        type: "string",
                        title: "Username",
                        description: "For a bot password this is the whole name it gave you — Ada@note.",
                        "x-note-visible-when": { field: "auth", equals: ["botPassword", "password"] }
                    },
                    password: {
                        type: "string",
                        title: "Password",
                        "x-note-visible-when": { field: "auth", equals: ["botPassword", "password"] }
                    },
                    token: {
                        type: "string",
                        title: "Access token",
                        description: "From an owner-only OAuth 2 consumer on the wiki.",
                        "x-note-visible-when": { field: "auth", equals: ["oauth2"] }
                    },
                    namespace: {
                        type: "integer",
                        title: "Namespace to mirror",
                        description: "0 is the article namespace. Talk, User and the rest are left on the wiki.",
                        default: 0,
                        minimum: 0
                    },
                    /**
                     * Both windows can be answered with **All** — an empty box, stored as `null`
                     * (`x-note-unlimited`, `@note/ui/schema-form`).
                     *
                     * It is a real answer and not the same as typing the maximum. A listing pass
                     * walks up to `MAX_SCAN` titles whatever this says (`service/source.ts`), so All
                     * means "everything the scan reaches, whatever that comes to" and keeps meaning
                     * that if the ceiling ever moves; 5000 means five thousand. Somebody who wants
                     * their whole wiki here should not have to know today's number to say so.
                     */
                    pages: {
                        type: "integer",
                        title: "Pages to mirror",
                        description:
                            "The most recently edited this many appear in the tree. Pages that have " +
                            "not been touched in longer stay on the wiki. All mirrors every page the " +
                            "listing reaches.",
                        default: 200,
                        minimum: 1,
                        maximum: 5000,
                        "x-note-unlimited": true
                    },
                    categories: {
                        type: "integer",
                        title: "Categories to mirror",
                        description:
                            "The largest this many become folders of links to the pages filed under " +
                            "them. 0 leaves categories off entirely; All makes a folder for every one " +
                            "of them, which on a large wiki is thousands.",
                        default: 100,
                        minimum: 0,
                        maximum: 5000,
                        "x-note-unlimited": true
                    }
                }
            },
            secrets: ["password", "token"],
            actions: [
                {
                    id: "refresh",
                    /** Re-reads the page list — ids and revisions, no text. Bounded. */
                    risk: "write",
                    name: "Check for changes now",
                    icon: "refresh-cw",
                    description: "Re-read the page list. The server does this on its own every five minutes.",
                    permission: "view"
                },
                {
                    id: "fetchAllPages",
                    /** Mirrors every listed page's text. Always asks. */
                    risk: "confirm",
                    name: "Fetch every page's text",
                    icon: "file-text",
                    description: "Mirrors the text of every listed page, so the agent and search can read them.",
                    confirm:
                        "This reads every page in the window from the wiki, a batch at a time, and can " +
                        "take a while. Pictures are left on the wiki. You can stop it from this menu."
                },
                {
                    id: "fetchEverything",
                    /** Every page plus every picture. The most expensive thing in the product. */
                    risk: "confirm",
                    name: "Fetch everything, with files",
                    icon: "download",
                    description: "The text of every page, plus every picture they embed.",
                    confirm:
                        "This mirrors the whole wiki — every page and every file it embeds — which " +
                        "may be a lot of megabytes. It runs in the background and can be stopped."
                },
                {
                    id: "stopFetching",
                    /** Ends a fetch in progress; only ever does less. */
                    risk: "write",
                    name: "Stop fetching",
                    icon: "circle-stop",
                    description: "Ends the fetch after the batch in flight. What is here stays here.",
                    permission: "view"
                }
            ]
        },
        {
            type: "mediawiki-page",
            // The wiki decides. `ensureRow` writes the page's title back on every pass, so a rename typed
            // here was reverted the next time the site was checked for changes.
            derived: true,
            name: "Wiki page",
            icon: "file-text",
            creatableIn: ["mediawiki-site"],
            // Nothing. A page's contents are the wiki's, and the mirror files what it fetches under
            // the site or under `mediawiki-media` — never under an article. Left undeclared it
            // defaulted to `"*"`, which put a "New…" offering a document inside every mirrored page:
            // a note filed where the next pass has no idea it is.
            contains: [],
            offered: false,
            referencable: true,
            // Copying a mirrored page would make a second one that no longer tracks the wiki. Reading
            // it and pasting from it is what is wanted, and that is the renderer's job, not a copy.
            copyable: false,
            /**
             * The two the page view already calls — declared, and declared at `view`.
             *
             * They were neither, and that was a bug with one symptom: a wiki **shared** with somebody
             * (ADR 0112) said "This requires edit permission" on every page. An action a manifest does
             * not name is checked at `edit` by the platform, which is the right default and the wrong
             * answer here, because the ordinary state of a mirrored wiki is a row with no text in it
             * (see the skill above) and opening one is what fetches it. The owner never noticed: they
             * hold `admin` over their own tree.
             *
             * `view` is what these cost, and — since the RPC body's `permission` stopped defaulting to
             * `edit` over the top of every declaration — saying so is what makes it true. Nothing is
             * loosened by it. Both are pulls, in the
             * direction the mirror runs — one page, or the page list — and neither can put anything
             * on the wiki or anything of the caller's into the tree: what arrives is what the wiki
             * says, translated, in a container whose content is by definition the wiki's. A reader who
             * may see the page may fill it in; a reader who may not, still may not.
             */
            actions: [
                {
                    id: "refresh",
                    /**
                     * The site's listing pass, asked for from a page in it — by the site's owner; anybody
                     * else holding only the page gets this page checked instead (the service decides, H3).
                     */
                    risk: "write",
                    name: "Check for changes now",
                    icon: "refresh-cw",
                    description:
                        "Re-read this wiki's page list, or this page alone where only the page is shared " +
                        "with you. The server checks the list on its own every five minutes.",
                    permission: "view"
                },
                {
                    id: "page",
                    /** One page, checked against the wiki and read again if it moved. What an open does. */
                    risk: "write",
                    name: "Fetch this page's text",
                    icon: "download",
                    description:
                        "Asks the wiki what this page is at now and reads it if it has changed. " +
                        "Opening a page does this anyway.",
                    permission: "view"
                }
            ],
            crdt: { schema: "document@1" }
        },
        {
            // A file on a wiki is not part of a page. It lives in the `File:` namespace with a page of
            // its own, and any number of articles embed the same upload — so mirroring one under the
            // article that happened to be fetched first would put the same bytes in the tree twice and
            // describe the wiki wrongly. They go here, once, and pages embed them by id.
            //
            // A picture is mirrored at all rather than linked because a plugin's page may not fetch
            // from another origin (`connect-src 'self'`): an `<img>` pointed at the wiki is a
            // broken image in every reader's browser.
            type: "mediawiki-media",
            // A drawer the mirror makes to put the wiki's uploads in, named by it.
            derived: true,
            name: "Wiki files",
            icon: "image",
            creatableIn: ["mediawiki-site"],
            offered: false,
            contains: ["file"],
            structural: true,
            referencable: true,
            copyable: false
        },
        {
            // The drawer the category folders live in, for the same reason `mediawiki-media` is one:
            // a site's children are its pages, and a wiki with two hundred categories would otherwise
            // bury them under folders. One row that expands, next to "Wiki files".
            type: "mediawiki-categories",
            derived: true,
            name: "Categories",
            icon: "tags",
            creatableIn: ["mediawiki-site"],
            offered: false,
            contains: ["mediawiki-category"],
            structural: true,
            referencable: true,
            copyable: false
        },
        {
            /**
             * One category: what the wiki says it is for, and links to the pages filed under it.
             *
             * **Links, not the pages themselves.** A page belongs to as many categories as it names
             * and a container has one parent, so a category that *held* its members would have to
             * take them away from the site — and from the other categories they are also in. A `link`
             * is the platform's own answer to exactly this: a place in the tree and nothing
             * else, resolving its title, icon and content from what it points at. So a page is in the
             * tree once, under its site, and appears in every category that files it.
             *
             * Subcategories are links too, pointing at the sibling folder. A wiki's category graph is
             * a graph — it has diamonds, and occasionally cycles — which a tree cannot hold and a set
             * of links does not have to.
             *
             * **It is not `structural`, and that is the change this type has had.** It was: a
             * category was a folder and nothing but, so a click expanded the row and the pane behind
             * it was the platform's own listing. But a category on a wiki is also a *page* — somebody
             * writes what belongs in it, what the neighbouring categories are for, and which of the
             * members is the one to read first — and a mirror that kept the filing and dropped the
             * prose was mirroring half of it. So the mirror reads the `Category:` page too, the view
             * below draws that description with the members underneath it, and a single click opens
             * the category the way a single click opens a page.
             *
             * The description lives in `config`, not in a `document@1` of its own, and
             * `WikiCategoryConfig` in `service/mirror.ts` has the reason: the platform answers a type
             * declaring `document@1` with that document *alone*, which would have made a category
             * with no description page — most of them — project as nothing at all. The service
             * answers `container.toText` with the description and the members together instead.
             */
            type: "mediawiki-category",
            derived: true,
            name: "Wiki category",
            icon: "tag",
            creatableIn: ["mediawiki-categories"],
            // `link` and nothing else. Naming it outright is also what lets this plugin's service
            // create one: a service may reach past its own types only into a child both manifests
            // name, and `link` is `creatableIn: ["*"]` (see `AclService.serviceMayReachInside`).
            contains: ["link"],
            offered: false,
            referencable: true,
            copyable: false
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;
