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
 * **Nothing bulk-loads.** A `pages` bound and a namespace filter decide what a site mirrors, and the
 * update check asks only for revision ids — one request for the whole site — before fetching the text
 * of pages that actually changed. A company wiki has tens of thousands of pages and this is a mirror,
 * not a fork.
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
                        description: "The most recently edited this many. Older pages stay on the wiki.",
                        default: 200
                    }
                }
            },
            secrets: ["password"]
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
