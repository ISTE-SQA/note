/**
 * The platform's base sheet for every plugin shadow root, constructed once for the page.
 *
 * It is deliberately almost empty. Everything the plugin needs to look like part of the shell — the
 * colours, the radii, the font — arrives by *inheritance*: CSS custom properties cross a shadow
 * boundary, so `--foreground` and friends set on `:root` in `index.css` are readable inside here.
 * Adopting the shell's own stylesheet instead would hand the plugin every shadcn class we have and
 * defeat the point of the boundary.
 *
 * A note for whoever is tempted to serve plugins through Vite's dev server one day: Vite injects a
 * component's CSS as `<style>` elements in the *document head*, which is outside every shadow root
 * and therefore both invisible to the plugin and leaking into the shell. Plugins are built (with
 * `cssCodeSplit: false`) even in development for exactly that reason — see `scripts/vite-note-plugin.mjs`.
 *
 * It lives in a module of its own because **two** hosts mount plugin code now: a container instance
 * (`ContainerHost`) and one of a plugin's own container-less views (`PluginViewHost`, ADR 0052). The
 * isolation those two set up has to be the same isolation, and a second copy of this string is the
 * obvious way for it to stop being.
 */
export const pluginBaseSheet = new CSSStyleSheet();
pluginBaseSheet.replaceSync(`
    :host { display: block; block-size: 100%; min-inline-size: 0; }
    .note-plugin-root { block-size: 100%; }
    .note-plugin-root, .note-plugin-root *, .note-plugin-root *::before, .note-plugin-root *::after {
        box-sizing: border-box;
    }
`);
