/**
 * What the rest of the MediaWiki plugin knows about a wiki.
 *
 * The same shape as mail's `MailProvider` and chat's `ChatSource`, and for the same reason:
 * everything above this is about containers, and everything below it is about somebody else's API. A
 * fake implementation of this interface is what the mirror is tested against, with no wiki anywhere.
 *
 * Note what is **not** here. There is no `edit`, no `create`, no `delete` and no `login` that grants
 * any of them. §7.8 asks for a mirror of an internal wiki, and a mirror that can write is a fork with
 * extra steps. The interface is the boundary where that is enforced: a plugin cannot call what its
 * source cannot do.
 */

/** A page's identity and current revision, without its text. What the update check works on. */
export interface WikiPageStub {
    /** MediaWiki's page id. Stable across renames, which titles are not, so the mirror keys on it. */
    pageId: number;
    title: string;
    /** The current revision id. Changes on every edit, which is the whole update check. */
    revisionId: number;
    /** ISO 8601, for display — "last edited on the wiki at". */
    editedAt: string;
    /**
     * Whether the page is a `#REDIRECT` — a signpost rather than a page.
     *
     * In the listing, and not discovered by reading the text, because the listing is now the only
     * thing a new site fetches: a redirect never becomes a container, so without this flag the
     * mirror would have to fetch every page to find out which ones it should not have fetched.
     */
    redirect: boolean;
}

/**
 * A page with its text. Not a {@link WikiPageStub}: `redirect` is a fact the *listing* reports, and
 * a fetched page carries the answer in its wikitext instead — a `#REDIRECT` line the parser sees.
 */
export interface WikiPageContent {
    pageId: number;
    title: string;
    revisionId: number;
    editedAt: string;
    /** The raw wikitext. Turned into markdown at mirror time (`markdown.ts`). */
    wikitext: string;
}

/** A file the wiki holds, as `[[File:name]]` refers to it — everything but the bytes. */
export interface WikiFileInfo {
    /** The name without its namespace: `Diagram.png`. */
    name: string;
    url: string;
    contentType: string;
    /**
     * MediaWiki's hash of the current version. It is the file's revision id in all but name, and it
     * is what lets a pass over an edited page skip re-downloading the pictures that did not change.
     */
    sha1: string;
    size: number;
    /** The picture's own dimensions, when it has any: a viewer that knows them does not jump. */
    width?: number;
    height?: number;
}

/**
 * One thing the wiki's own search found (ADR 0062).
 *
 * The mirror holds a window — the `pages` most recently edited — so a wiki of any size has more
 * outside it than in it, and `list=search` is how the rest is reached. What comes back is a stub with
 * a quotation attached: enough to draw a result row, and not the page.
 */
export interface WikiSearchHit {
    pageId: number;
    title: string;
    /**
     * The wiki's own extract, with the matched words already marked.
     *
     * MediaWiki highlights its snippets itself, which is better than anything this could do
     * downstream: it knows what its own search matched, including the stems and the synonyms.
     */
    snippet: string;
    /** ISO 8601, when the page was last edited. */
    editedAt: string;
}

export interface WikiSource {
    /**
     * The `limit` **most recently edited** pages of a namespace, with their revision ids and no text.
     *
     * Recency rather than the alphabet, which is what the setting has always claimed and what the
     * update check wants: a page that changed upstream is by definition one of the most recently
     * edited, so the window a pass looks at is the window changes arrive in. Alphabetical order made
     * `pages: 200` mean "everything up to Barometer", and a wiki whose edits happened under S was
     * mirrored once and never updated again.
     *
     * Ids and timestamps only, which is what makes the periodic check affordable — and, since a
     * page's text is now fetched when somebody opens it, what makes adding a site cost one listing
     * instead of the whole wiki.
     */
    listPages(namespace: number, limit: number): Promise<WikiPageStub[]>;
    /** The wikitext of specific pages, fetched in batches. Only ever called for pages that changed. */
    fetchPages(titles: string[]): Promise<WikiPageContent[]>;
    /** Where the files a page embeds live and what they are, without fetching any of them. */
    listFiles(names: string[]): Promise<WikiFileInfo[]>;
    /** The bytes of one file. Called only for a file that is new or whose hash moved. */
    downloadFile(file: WikiFileInfo): Promise<Uint8Array>;
    /**
     * What the **wiki** finds, which is not the same question as what has been mirrored (ADR 0062).
     *
     * One request for the whole site, unlike chat's per-room search: MediaWiki's `list=search` spans
     * every page in the searched namespaces, which is the API this mirror has always wanted and the
     * reason a wiki's upstream search costs one round trip rather than eight.
     *
     * The query goes through untouched — MediaWiki's search syntax (`insource:`, `intitle:`) is the
     * wiki's own, and anybody who has used the site knows it.
     */
    search(query: string, limit: number): Promise<WikiSearchHit[]>;
    close(): Promise<void>;
}

/**
 * How a site signs in (ADR 0033). Four, because these are the four things a MediaWiki will accept
 * from something that is not a browser:
 *
 * - `none` — anonymous. The default, and right for any wiki whose readers do not log in.
 * - `botPassword` — `Special:BotPasswords`: a second, scoped, separately revocable credential for one
 *   account, sent through the old `action=login`. **The only one that works on a wiki behind SSO**,
 *   because MediaWiki checks a bot password itself rather than handing the attempt to whatever
 *   extension owns the login form.
 * - `password` — an ordinary account through `action=clientlogin`, for a wiki that still has local
 *   passwords. A wiki that does not will answer with a redirect to its identity provider, which is a
 *   thing a mirror cannot follow and is reported as such.
 * - `oauth2` — a bearer token from an owner-only consumer, for the wikis that have the OAuth
 *   extension. No cookie jar and no login round trip: the token is the whole of it.
 */
export type WikiAuthMethod = "none" | "botPassword" | "password" | "oauth2";

export interface WikiSiteSettings {
    url: string;
    auth: WikiAuthMethod;
    username: string;
    password: string;
    /** The bearer token, for `oauth2`. Empty for every other method. */
    token: string;
    namespace: number;
    pages: number;
}

const METHODS: readonly WikiAuthMethod[] = ["none", "botPassword", "password", "oauth2"];

/** Reads a site container's `config` plus its secrets into settings, applying the defaults. */
export function readSettings(config: Record<string, unknown>, secrets: Record<string, string>): WikiSiteSettings {
    const text = (key: string): string => (typeof config[key] === "string" ? config[key] : "");
    const number = (key: string, fallback: number): number =>
        typeof config[key] === "number" ? (config[key] as number) : fallback;

    const username = text("username");
    const password = secrets.password ?? "";
    const declared = text("auth");
    return {
        // A trailing slash turns every request path into a double slash, which some wikis answer with
        // a redirect the fetch refuses to follow. Same line, same reason, as the chat plugin.
        url: text("url").replace(/\/+$/, ""),
        // A site added before the method was a question has no `auth` and must keep behaving exactly
        // as it did: it sent `action=login` when it had both halves of a credential and nothing when
        // it did not, which is `botPassword` and `none` under their new names.
        auth: METHODS.includes(declared as WikiAuthMethod)
            ? (declared as WikiAuthMethod)
            : username && password
              ? "botPassword"
              : "none",
        username,
        password,
        token: secrets.token ?? "",
        namespace: number("namespace", 0),
        pages: Math.min(Math.max(number("pages", 200), 1), 5000)
    };
}

/**
 * How many pages a listing pass will enumerate before it stops, whatever the site's `pages` says.
 *
 * The recency window is computed here rather than by the wiki — `allpages` has no way to sort by
 * last edit — so finding the newest 200 of a wiki means walking its titles. Five hundred ids come
 * back per request, so this is ten requests for a large wiki and one for a small one, every five
 * minutes. Beyond it the window is drawn from what was seen, and the mirror says so in the log.
 */
export const MAX_SCAN = 5000;
