/**
 * The MediaWiki action API's answers, in the shape this plugin reads them: the slice of `query`,
 * `login` and `clientlogin` it asks for, and nothing it does not.
 *
 * A module of its own because two others read it — the session that sends the calls and the source
 * that turns their answers into stubs and pages.
 */

interface ApiRevision {
    revid?: number;
    timestamp?: string;
    slots?: { main?: { "*"?: string } };
}

interface ApiImageInfo {
    url?: string;
    timestamp?: string;
    mime?: string;
    sha1?: string;
    size?: number;
    width?: number;
    height?: number;
}

export interface ApiPage {
    pageid?: number;
    title?: string;
    missing?: string;
    /** Present (and empty) when the page is a redirect. `prop=info` puts it there. */
    redirect?: string;
    revisions?: ApiRevision[];
    imageinfo?: ApiImageInfo[];
}

export interface ApiResponse {
    query?: {
        pages?: Record<string, ApiPage> | ApiPage[];
        search?: { pageid?: number; title?: string; snippet?: string; timestamp?: string }[];
        allcategories?: { "*"?: string; size?: number }[];
        categorymembers?: { pageid?: number; title?: string; type?: string }[];
        redirects?: { from: string; to: string }[];
        general?: { mainpage?: string };
        tokens?: { logintoken?: string };
        userinfo?: { id?: number; name?: string };
    };
    error?: { code?: string; info?: string };
    login?: { result?: string; reason?: string; lgusername?: string };
    clientlogin?: {
        status?: string;
        message?: string;
        messagecode?: string;
        username?: string;
        redirecttarget?: string;
    };
    continue?: Record<string, string>;
}

/** MediaWiki answers `pages` as a map keyed by page id on older wikis and an array on newer ones. */
export function pagesOf(response: ApiResponse): ApiPage[] {
    const pages = response.query?.pages;
    if (!pages) {
        return [];
    }
    return Array.isArray(pages) ? pages : Object.values(pages);
}
