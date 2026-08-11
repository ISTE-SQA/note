import App from "@/App.vue";
import { registerServiceWorker } from "@/lib/service-worker";
import { router } from "@/router";
import { createApp } from "vue";
import "@/index.css";

// Before the app mounts, so the worker is installing while the first view renders. It never blocks
// anything: a browser without service workers gets a logged line and an otherwise identical shell.
registerServiceWorker();

createApp(App).use(router).mount("#app");
