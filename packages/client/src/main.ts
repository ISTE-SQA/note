import { bootMark } from "@/lib/boot-timeline";
import App from "@/App.vue";
import { embed } from "@/components/plugin/embed";
import { registerServiceWorker } from "@/lib/service-worker";
import { applySystemClock } from "@/lib/system-clock";
import { startWindowControls } from "@/lib/window-controls";
import { installSheetDim } from "@note/ui/lib/sheet-dim";
import { installSheetDrag } from "@note/ui/lib/sheet-drag";
import { router } from "@/router";
import { provideEmbedder } from "@/state/plugins/ui-api";
import { createApp } from "vue";
import "@/index.css";
/*
 * vue-sonner ships its positioning as a stylesheet you have to ask for, and `components/ui/sonner` is
 * CLI-owned output that does not ask for it. Without it the toaster's `<ol>` is `position: static`, so
 * every toast is laid out *in the document* under the shell — which is why the page grew a scrollbar
 * whenever something went wrong, and a horizontal one at that: a 356px toast is wider than the shell
 * is allowed to be squeezed. Imported here rather than in the component so the generated file stays
 * generated.
 */
import "vue-sonner/style.css";

// Before the app mounts, so the worker is installing while the first view renders. It never blocks
// anything: a browser without service workers gets a logged line and an otherwise identical shell.
registerServiceWorker();

/*
 * How much of the top edge the window's own buttons take, published as custom properties before the
 * first frame (ADR 0002). In a browser it establishes that the answer is "none" and stops; in the
 * desktop app it is what keeps the rightmost tab strip from drawing a tab under the close button.
 */
startWindowControls();

/*
 * The desktop app's clock and region, as the default for every date the shell and its plugins format
 * (`lib/system-clock.ts`). Before the app mounts, so no frame is drawn in the wrong clock.
 */
applySystemClock();

/*
 * The phone's bottom panels move with the finger — up to grow, down to settle or go — as Android's do.
 * One listener on the document for every panel, the plugins' included (`@note/ui/lib/sheet-drag`).
 */
installSheetDrag();
// And a tap on the dim behind one closes it, which reka stopped doing for a menu's dim in 2.10.5.
installSheetDim();

/*
 * The shell's embed mounter, handed to the plugin registry before anything is mounted — and so before
 * any plugin is loaded or any core view is drawn, the only callers of `ui.embed`. Mounting an embed
 * draws a component, and the registry cannot import one: the component tree imports the registry.
 */
provideEmbedder(embed);

bootMark("script");
createApp(App).use(router).mount("#app");
bootMark("mounted");

/*
 * The ground colour `public/theme.js` painted before the first paint, handed back to the stylesheet.
 *
 * That script writes `background-color` and `color-scheme` straight onto `<html>` so the document is
 * never white while the CSS is still on its way. They are inline styles, which outrank the sheet, so
 * leaving them there would freeze both properties at whatever the theme was on load — the toggle in
 * settings would stop changing the ground under the app. By here the sheet is applied and `:root` and
 * `.dark` can have the job back.
 */
document.documentElement.style.removeProperty("background-color");
document.documentElement.style.removeProperty("color-scheme");
