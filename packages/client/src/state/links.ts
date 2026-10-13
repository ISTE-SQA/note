import { logger } from "@/lib/logger";
import { api, currentUser } from "@/state/auth";
import { findContainers } from "@/state/containers";
import { linkHandlingTypes, openLinkIn, pluginRegistryStatus, whenPluginsSettled } from "@/state/plugins";
import { shallowRef, watch } from "vue";
import { toast } from "vue-sonner";

/**
 * Links that open **inside Note** — a wiki's article URL opens the mirrored page, a `mailto:` starts a
 * new message — wherever they are drawn (2026-10-13).
 *
 * One listener on the document, like the tooltips: every surface that draws a link draws an `<a>`, in
 * the shell or in a plugin's shadow root, and the mail frame repeats its clicks on one in the page. A
 * plugin that handles a click itself (a wiki page's own links) calls `preventDefault`, and the
 * listener is on the way back up, so it leaves those alone.
 *
 * Which links are kept is decided **on the click**, synchronously — once the click is past, the
 * browser has navigated — so the prefixes every instance answers for are read ahead of time
 * ({@link refreshLinkClaims}) and the slow half runs after the click is kept. A claimant that cannot
 * open the link after all hands it to the browser, as if nothing had been in the way.
 */

interface Claim {
    prefix: string;
    containerId: string;
}

const claims = shallowRef<Claim[]>([]);

/** How many instances of one type are asked about; more wikis than this is not somebody's account. */
const PER_TYPE = 50;

let refreshing: Promise<void> | undefined;
let refreshedAt = 0;

/** Reads again which prefixes each instance answers for. One at a time; a caller during one joins it. */
export function refreshLinkClaims(): Promise<void> {
    refreshing ??= (async () => {
        try {
            await whenPluginsSettled();
            if (!currentUser.value) {
                claims.value = [];
                return;
            }
            const found: Claim[] = [];
            for (const { type, handler } of linkHandlingTypes()) {
                const response = await api.search({ q: "", type: [type], limit: PER_TYPE });
                const containers = await findContainers(response.hits.map((hit) => hit.containerId));
                for (const container of containers.values()) {
                    for (const prefix of handler.claims(container)) {
                        found.push({ prefix: prefix.toLowerCase(), containerId: container.id });
                    }
                }
            }
            // The most specific first: two wikis on one host under different paths both claim it.
            claims.value = found.sort((left, right) => right.prefix.length - left.prefix.length);
            refreshedAt = Date.now();
        } catch (error) {
            logger.warn("could not read which links open in Note", error);
        } finally {
            refreshing = undefined;
        }
    })();
    return refreshing;
}

/** The containers that answer for `href`, most specific first. */
export function claimantsOf(href: string): string[] {
    const lower = href.toLowerCase();
    return claims.value.filter((claim) => lower.startsWith(claim.prefix)).map((claim) => claim.containerId);
}

/** The `<a>` a click landed in, through shadow roots. */
function anchorOf(event: Event): HTMLAnchorElement | undefined {
    for (const target of event.composedPath()) {
        if (target instanceof HTMLAnchorElement && target.hasAttribute("href")) {
            return target;
        }
    }
    return undefined;
}

async function openKept(href: string, claimants: string[]): Promise<void> {
    for (const containerId of claimants) {
        try {
            const open = await openLinkIn(containerId, href);
            if (open) {
                // Imported on use, as the notification centre does: navigation pulls in the layout.
                const { openContainer } = await import("@/components/search/navigate");
                await openContainer(open);
                return;
            }
        } catch (error) {
            logger.warn("could not open a link in Note", href, error);
        }
    }
    if (href.toLowerCase().startsWith("mailto:")) {
        toast.error("Could not start a new message", { description: href.slice("mailto:".length) });
        return;
    }
    // Nobody could after all — a page the wiki does not have, an address that is not an article. Where
    // it would have gone: the user activation of the click lasts long enough for this to be a popup
    // somebody asked for, and the desktop and Android hosts send it to the system browser as before.
    window.open(href, "_blank", "noopener,noreferrer");
}

function onClick(event: MouseEvent): void {
    // A click somebody already handled, a middle click, or one with a modifier — which asks for the
    // browser's own behaviour (a new tab, a download) and gets it.
    if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
    ) {
        return;
    }
    const anchor = anchorOf(event);
    // `data-note-external` is a link that means to leave — "Open on the wiki" under a mirrored page.
    if (!anchor || anchor.hasAttribute("download") || anchor.hasAttribute("data-note-external")) {
        return;
    }
    const href = anchor.href;
    const claimants = claimantsOf(href);
    if (Date.now() - refreshedAt > 60_000) {
        // For the next click: a wiki connected since the last read, an account added.
        void refreshLinkClaims();
    }
    if (claimants.length === 0) {
        return;
    }
    event.preventDefault();
    void openKept(href, claimants);
}

/** Installs the listener, and reads the claims whenever the plugins (re)load or somebody signs in. */
export function installLinkHandling(): () => void {
    document.addEventListener("click", onClick);
    const stop = watch(
        [pluginRegistryStatus, () => currentUser.value?.id],
        ([status]) => {
            if (status === "ready") {
                void refreshLinkClaims();
            }
        },
        { immediate: true }
    );
    return () => {
        document.removeEventListener("click", onClick);
        stop();
    };
}
