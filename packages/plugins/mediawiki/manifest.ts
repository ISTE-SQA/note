import type { PluginManifestInput } from "@note/protocol";

/**
 * MediaWiki (`Note.md` §7.8): an internal wiki the user adds, and its pages, mirrored for reading.
 *
 * The third integration and the shape is by now familiar (ADR 0010) — a site is an account container
 * with a `configSchema` and a secret, a page is a mirrored container nobody creates by hand, and a
 * page's content is declared `document@1` so the platform can search it, the agent can read it and a
 * document can embed it without this plugin running.
 *
 * **It is read-only, and that is a design decision rather than an unfinished half.** §7.8 asks for a
 * mirror of an internal wiki, and the wiki stays the place where wiki pages are written. There is no
 * write path anywhere in this plugin: no edit action, no `save` RPC, no capability that mutates, and
 * the credential is optional because a wiki that allows anonymous read needs none. What a reader
 * cannot do, a bug cannot do either.
 *
 * **Nothing bulk-loads by itself** (ADR 0023). Adding a site fetches the page *list* — ids, titles
 * and revision ids, no text — and makes a row per page; a page is read when somebody opens it, and
 * kept up to date only from then on. A company wiki has tens of thousands of pages and this is a
 * mirror, not a fork.
 *
 * **Wanting all of it is a menu item.** The two `fetch…` actions below are the way to say "keep this
 * whole wiki here", which is a real thing to want — the agent can only read what is mirrored — and
 * they are the only paths in the plugin that ask for everything. They run in the background, pace
 * themselves, and stop when told.
 */
export const manifest = {
    id: "dev.note.mediawiki",
    version: "0.1.0",
    name: "MediaWiki",
    description: "Internal MediaWiki sites, mirrored into the tree as readable pages.",
    icon: "book-open",
    backend: {
        baseUrl: process.env.MEDIAWIKI_SERVICE_URL ?? "http://127.0.0.1:4313",
        events: ["container.changed"]
    },
    containerTypes: [
        {
            type: "mediawiki-site",
            name: "MediaWiki site",
            icon: "book-open",
            creatableIn: ["directory"],
            contains: ["mediawiki-page", "mediawiki-media"],
            structural: true,
            referencable: true,
            copyable: false,
            requiresConfiguration: true,
            configSchema: {
                type: "object",
                required: ["url"],
                properties: {
                    url: {
                        type: "string",
                        title: "Wiki URL",
                        description: "For example https://wiki.example.com — the path holding api.php."
                    },
                    username: {
                        type: "string",
                        title: "Username",
                        description: "Only for a wiki that does not allow anonymous reading. Leave empty otherwise."
                    },
                    password: { type: "string", title: "Password or bot password" },
                    namespace: {
                        type: "integer",
                        title: "Namespace to mirror",
                        description: "0 is the article namespace. Talk, User and the rest are left on the wiki.",
                        default: 0
                    },
                    pages: {
                        type: "integer",
                        title: "Pages to mirror",
                        description:
                            "The most recently edited this many appear in the tree. Pages that have " +
                            "not been touched in longer stay on the wiki.",
                        default: 200
                    }
                }
            },
            secrets: ["password"],
            actions: [
                {
                    id: "refresh",
                    name: "Check for changes now",
                    icon: "refresh-cw",
                    description: "Re-read the page list. The server does this on its own every five minutes.",
                    permission: "view"
                },
                {
                    id: "fetchAllPages",
                    name: "Fetch every page's text",
                    icon: "file-text",
                    description: "Mirrors the text of every listed page, so the agent and search can read them.",
                    confirm:
                        "This reads every page in the window from the wiki, a batch at a time, and can " +
                        "take a while. Pictures are left on the wiki. You can stop it from this menu."
                },
                {
                    id: "fetchEverything",
                    name: "Fetch everything, with files",
                    icon: "download",
                    description: "The text of every page, plus every picture they embed.",
                    confirm:
                        "This mirrors the whole wiki — every page and every file it embeds — which " +
                        "may be a lot of megabytes. It runs in the background and can be stopped."
                },
                {
                    id: "stopFetching",
                    name: "Stop fetching",
                    icon: "circle-stop",
                    description: "Ends the fetch after the batch in flight. What is here stays here.",
                    permission: "view"
                }
            ]
        },
        {
            type: "mediawiki-page",
            name: "Wiki page",
            icon: "file-text",
            creatableIn: ["mediawiki-site"],
            offered: false,
            referencable: true,
            // Copying a mirrored page would make a second one that no longer tracks the wiki. Reading
            // it and pasting from it is what §7.8 asks for, and that is the renderer's job, not a copy.
            copyable: false,
            crdt: { schema: "document@1" }
        },
        {
            // A file on a wiki is not part of a page. It lives in the `File:` namespace with a page of
            // its own, and any number of articles embed the same upload — so mirroring one under the
            // article that happened to be fetched first would put the same bytes in the tree twice and
            // describe the wiki wrongly. They go here, once, and pages embed them by id.
            //
            // A picture is mirrored at all rather than linked because a plugin's page may not fetch
            // from another origin (`connect-src 'self'`, D9): an `<img>` pointed at the wiki is a
            // broken image in every reader's browser.
            type: "mediawiki-media",
            name: "Wiki files",
            icon: "image",
            creatableIn: ["mediawiki-site"],
            offered: false,
            contains: ["file"],
            structural: true,
            referencable: true,
            copyable: false
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;
