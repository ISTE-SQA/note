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
    /**
     * When this version of the file was uploaded, as the wiki reports it. Empty where it does not.
     *
     * Free — `iiprop` carries it in the same request as the URL and the hash — and it is what dates
     * the mirrored file container, so a picture uploaded in 2019 is not filed under the afternoon it
     * was downloaded here (ADR 0184).
     */
    uploadedAt: string;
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

/**
 * A category on the wiki, as `list=allcategories` reports it.
 *
 * A category exists on a wiki as soon as one page files itself under it, whether or not anybody ever
 * wrote the `Category:` page describing it — which is why this is a *name and a count* rather than a
 * page stub. Mirroring only the ones with a page written would leave out most of how a wiki is
 * actually organised: the description is optional, the filing is the point.
 */
export interface WikiCategoryStub {
    /** The name without its namespace: `Internal`, not `Category:Internal`. */
    name: string;
    /**
     * How many things the wiki files under it, subcategories and files included.
     *
     * The update check, and the reason a poll over a wiki with hundreds of categories is affordable:
     * a category whose count has not moved has not gained or lost a member, so its listing is not
     * read again. It is the `revisionId` comparison of {@link WikiPageStub}, in the one currency a
     * category has.
     */
    size: number;
}

/**
 * The `Category:` page a category has, when somebody wrote one.
 *
 * A category and its page are two different things on a wiki: the category exists because pages name
 * it, and the page exists because somebody sat down and described it. Most categories never get one,
 * which is why this is a separate lookup over the window {@link WikiCategoryStub} defines rather than
 * a field on it — and why a category with no page here is the ordinary case, not a failure.
 *
 * Ids and a revision, no text. Same split as {@link WikiPageStub} and for the same reason: this is
 * the *update check*, cheap enough to make every pass, and the description itself is fetched only for
 * a category whose page is new or has been edited since.
 */
export interface WikiCategoryPageStub {
    /** The name without its namespace, so it matches {@link WikiCategoryStub.name}. */
    name: string;
    pageId: number;
    revisionId: number;
    editedAt: string;
}

/** One thing filed under a category: a page, or a category of its own. */
export interface WikiCategoryMember {
    pageId: number;
    /** The full title, `Category:` prefix and all when this is a subcategory. */
    title: string;
    kind: "page" | "subcat";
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
    /**
     * What the wiki says about *these* pages right now — ids and revisions, no text.
     *
     * {@link listPages} asked about a window; this asks about a page somebody is looking at. Both
     * answer the same question in the same currency, and the split is about who is waiting: the
     * listing pass runs on a timer over a whole site, and a reader opening one page cannot be told to
     * come back in five minutes to find out whether what they are reading is current.
     *
     * The cheap half of the pair on purpose. A page whose revision has not moved is answered in a few
     * hundred bytes and nothing is fetched, which is what makes checking on every open affordable —
     * the same bargain the listing pass has always made, for one page instead of five thousand.
     */
    pageStubs(titles: string[]): Promise<WikiPageStub[]>;
    /** The wikitext of specific pages, fetched in batches. Only ever called for pages that changed. */
    fetchPages(titles: string[]): Promise<WikiPageContent[]>;
    /**
     * When one page was **created** — the timestamp of its first revision (ADR 0184).
     *
     * Its own call, and one page at a time, because MediaWiki allows `rvlimit` only with a single
     * title: asking for the oldest revision of fifty pages is an error rather than a batch. So the
     * mirror asks once per page, the first time it stores that page's text, and never again — the
     * date a page was created is the one fact about it that cannot change.
     *
     * Undefined where the wiki will not say: a page that has since been deleted, an API that refuses
     * the query. A page with no creation date is dated by its latest revision like everything else.
     */
    firstEditedAt(title: string): Promise<string | undefined>;
    /** Where the files a page embeds live and what they are, without fetching any of them. */
    listFiles(names: string[]): Promise<WikiFileInfo[]>;
    /** The bytes of one file. Called only for a file that is new or whose hash moved. */
    downloadFile(file: WikiFileInfo): Promise<Uint8Array>;
    /**
     * The categories this wiki files its pages under, biggest first.
     *
     * Biggest rather than alphabetical, and for the reason spelled out on {@link listPages}: the
     * alphabet made a window mean "everything up to Barometer". A category's size is the only cheap
     * ordering a wiki offers for them, and it is a good one — the categories that organise the most
     * pages are the ones worth having in the tree, and the long tail of two-page categories is not.
     */
    listCategories(limit: number): Promise<WikiCategoryStub[]>;
    /**
     * What is filed under one category: its pages and its subcategories, and no files.
     *
     * Files are left out because a wiki's uploads are already mirrored once, under the site's `Media`
     * folder, and a category is a way of *finding pages*. `list=categorymembers` is the wiki's own
     * answer to this and the only one there is — a category's membership is not written in its page,
     * it is the set of pages that named it.
     */
    categoryMembers(name: string, limit: number): Promise<WikiCategoryMember[]>;
    /**
     * Which of these categories have a `Category:` page, and which revision each is at.
     *
     * The description half of a category (§7.8): the prose somebody wrote about what belongs in it,
     * which the tree had no room for while a category was a folder and nothing else. Asked for the
     * whole window in one batch of fifty titles, with no text — a category whose page has not been
     * edited is never read, exactly as a page whose revision has not moved is not.
     *
     * A name that comes back is a category with a page; one that does not is a category that exists
     * only because pages file themselves under it, which is most of them.
     */
    categoryPages(names: string[]): Promise<WikiCategoryPageStub[]>;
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
    /**
     * The wiki's **main page** — `siteinfo`'s `mainpage`, which is `MediaWiki:Mainpage` on the wiki
     * and `Main Page` on one nobody configured — with any redirect followed, and no text.
     *
     * What a site opens onto. Undefined for a wiki whose main page does not exist. Optional so that a
     * source which cannot say — a fake — leaves the site opening onto nothing rather than failing.
     */
    mainPage?(): Promise<WikiPageStub | undefined>;
    close(): Promise<void>;
}

/**
 * How a site signs in (ADR 0010). Four, because these are the four things a MediaWiki will accept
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
    /**
     * How many pages the listing window holds, already resolved: **All is a number by the time it
     * gets here.** The dialog stores `null` for it and {@link readSettings} turns that into
     * {@link MAX_SCAN}, so nothing downstream has two cases to think about.
     */
    pages: number;
    /**
     * How many of the wiki's categories become folders in the tree. 0 leaves categories off entirely.
     *
     * Separate from `pages` because it is a different question with a different cost: the page window
     * is one listing however large it is, and each category in this window is a listing of its own
     * the first time it is seen and whenever its size moves. A hundred is a wiki's real organising
     * structure; a thousand is its long tail of two-page categories, which is a lot of folders.
     */
    categories: number;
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
        pages: limit(config, "pages", 200, 1),
        // Zero is a real answer here, unlike `pages`: a wiki that organises by hand rather than by
        // category should not grow an empty folder saying so.
        categories: limit(config, "categories", 100, 0)
    };
}

/**
 * A window over the wiki, clamped — and `null` for "all of it".
 *
 * `null` is what the configure dialog stores for **All** (`x-note-unlimited` in the manifest), and it
 * has to be told apart from an absent key: absent is a site added before the field existed, and its
 * answer is the default. Both end at {@link MAX_SCAN}, because a listing pass cannot see past it
 * however the site is configured — so All is not a bigger number, it is the promise that this setting
 * stops being the limit.
 */
function limit(config: Record<string, unknown>, key: string, fallback: number, least: number): number {
    if (config[key] === null) {
        return MAX_SCAN;
    }
    const asked = typeof config[key] === "number" ? (config[key] as number) : fallback;
    return Math.min(Math.max(asked, least), MAX_SCAN);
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
