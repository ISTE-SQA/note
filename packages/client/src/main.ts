import App from "@/App.vue";
import { registerServiceWorker } from "@/lib/service-worker";
import { router } from "@/router";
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

createApp(App).use(router).mount("#app");
