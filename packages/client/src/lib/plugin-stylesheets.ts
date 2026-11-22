/**
 * The stylesheets plugins adopt into their shadow roots: each loaded plugin's sheets, and the
 * url-keyed cache they are fetched through.
 *
 * A module of its own because two sides need it and neither may import the other: the plugin loader
 * (`state/plugins`) fills it as a plugin comes up and empties it as one goes, and the shadow-root
 * setup (`lib/plugin-shadow.ts`, used by the components that mount plugin code) reads it. Reading
 * it from the registry itself made the registry and the component tree one import cycle.
 */
import { shallowReactive } from "vue";

/** Plugin id → the sheets that plugin adopts, while it is loaded. Reactive, as the registry it came from was. */
const pluginSheets = shallowReactive(new Map<string, CSSStyleSheet[]>());

/** The stylesheets a loaded plugin adopts into its shadow roots. */
export function stylesheetsFor(pluginId: string): CSSStyleSheet[] {
    return pluginSheets.get(pluginId) ?? [];
}

/** Records the sheets a plugin adopts; set as the plugin enters the registry, before it activates. */
export function setPluginStylesheets(pluginId: string, styles: CSSStyleSheet[]): void {
    pluginSheets.set(pluginId, styles);
}

/** Forgets a plugin's sheets as it leaves the registry. */
export function forgetPluginStylesheets(pluginId: string): void {
    pluginSheets.delete(pluginId);
}

/**
 * url → sheet, fetched once per plugin version. The URLs are content-hashed, so an upgrade produces a
 * new key and the old sheet falls out of the map when its plugin is unloaded.
 *
 * Constructed stylesheets rather than `<style>` tags or a `<link>`: a constructed sheet is CSSOM, so
 * it is not subject to `style-src`, one object serves every shadow root that adopts it, and there is
 * no element inside the plugin's tree for the plugin to delete or rewrite.
 */
const sheets = new Map<string, Promise<CSSStyleSheet>>();

/** The constructed sheet at `url`, fetched once; a failed fetch is not kept, so a retry asks again. */
export function stylesheet(url: string): Promise<CSSStyleSheet> {
    const existing = sheets.get(url);
    if (existing) {
        return existing;
    }
    const pending = (async () => {
        // The asset proxy is deliberately unauthenticated — `import()` cannot carry a bearer header,
        // so CSS is fetched the same way for consistency rather than being the one authenticated
        // asset request.
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`its stylesheet ${url} returned ${response.status}`);
        }
        const sheet = new CSSStyleSheet();
        // `replaceSync` drops `@import` rules. Plugin builds emit a single flat stylesheet
        // (`cssCodeSplit: false` in `scripts/vite-note-plugin.mjs`), so there is nothing to drop.
        sheet.replaceSync(await response.text());
        return sheet;
    })();
    sheets.set(url, pending);
    // A sheet that could not be fetched is not kept: the plugin that asked is unloaded without ever
    // having been loaded, which is not a path that clears it, so every retry was failed by this map
    // without a request until the page was reloaded.
    pending.catch(() => {
        if (sheets.get(url) === pending) {
            sheets.delete(url);
        }
    });
    return pending;
}

/** Drops these urls' sheets from the cache, as their plugin is unloaded. */
export function releaseStylesheets(urls: readonly string[]): void {
    for (const url of urls) {
        sheets.delete(url);
    }
}
