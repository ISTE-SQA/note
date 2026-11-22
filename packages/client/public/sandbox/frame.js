/*
 * The sandbox's loader (ADR 0225). Classic script, no build step: it is the one piece of code in the
 * frame the shell owns, and it does exactly one thing.
 *
 * It says it is ready, takes **one** message from the page that framed it — a plugin script to run
 * and the port to talk over — and adds that script. A script only from a plugin's own assets on this
 * origin: the policy already refuses anything that is not `'self'`, and this narrows `'self'` to the
 * one path where the platform serves bundles and nothing else (`plugins/assets.ts` will not serve
 * HTML, and the API's JSON and blobs are `nosniff`, which a `<script>` refuses).
 *
 * The plugin's script finds the port at `self.noteSandbox.port`. Everything after this is between it
 * and the component that framed it; the port is how both sides know who they are talking to, since
 * this document's origin is opaque and `postMessage` can say nothing better than `"*"` to it.
 */
(function () {
    "use strict";

    function load(event) {
        if (event.source !== window.parent) {
            return;
        }
        const data = event.data;
        const port = event.ports && event.ports[0];
        if (!data || data.type !== "note:sandbox-load" || typeof data.script !== "string" || !port) {
            return;
        }
        let url;
        try {
            url = new URL(data.script, location.href);
        } catch {
            return;
        }
        if (url.origin !== location.origin || url.pathname.indexOf("/api/plugins/") !== 0) {
            return;
        }
        window.removeEventListener("message", load);
        window.noteSandbox = { port: port };
        const script = document.createElement("script");
        script.src = url.href;
        script.onerror = function () {
            port.postMessage({ type: "failed", message: "The viewer could not be loaded." });
        };
        document.head.appendChild(script);
    }

    window.addEventListener("message", load);
    window.parent.postMessage({ type: "note:sandbox-ready" }, "*");
})();
