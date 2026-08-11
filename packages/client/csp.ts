import type { Plugin } from "vite";

/**
 * The Content Security Policy that makes the plugin isolation claim true (Note.md §2.4.2, D4).
 *
 * Plugin code runs in the shell's own page. Everything that stops a compromised or merely careless
 * plugin from phoning home is in this string — `connect-src 'self'` is not a nicety, it is the entire
 * reason the platform proxies plugin assets through its own origin instead of letting the browser
 * fetch them from the plugin's.
 *
 * It is applied **in development too**. The e2e suite runs against the Vite dev server, and a policy
 * that only exists in production is a policy nobody ever tests. Development gets it as a response
 * header (which is also where `frame-ancestors` can live); the build injects the equivalent
 * `<meta http-equiv>` into `index.html`.
 *
 * ### Why each relaxation is here
 *
 * - **`style-src 'unsafe-inline'`** — two independent needs, both real:
 *   1. `reka-ui`'s `ScrollAreaViewport` renders a literal `<style>` element to hide native
 *      scrollbars, and CLAUDE.md requires that component everywhere the shell scrolls. It supports a
 *      `nonce`, but a nonce has to be minted per response by the server that serves `index.html`,
 *      and the shell is a static bundle today.
 *   2. In development, Vite delivers every stylesheet — Tailwind's output included — by creating
 *      `<style>` elements from JavaScript so it can hot-replace them.
 *
 *   Plugin CSS specifically does **not** need it: it is adopted into a shadow root as a constructed
 *   `CSSStyleSheet`, which is CSSOM and not subject to `style-src` at all.
 *
 * - **`img-src data: blob:`** — `data:` for inlined icons (Vite inlines assets under 4 kB), `blob:`
 *   for object URLs, which is how the file plugin will show an upload before it has a URL.
 *
 * - **`font-src data:`** — the same Vite inlining threshold applies to fonts in a plugin's bundle,
 *   and the plugin's build is not ours to configure per plugin.
 *
 * - **`connect-src` and the dev origin** — Vite's HMR socket. `'self'` already covers a `ws:` URL on
 *   the page's own origin in current browsers, but the dev origins are named explicitly rather than
 *   trusting that, and they are named, not `*`.
 *
 * There is deliberately **no** `'unsafe-eval'` and no `'wasm-unsafe-eval'`. The latter will be needed
 * when the client gains its Loro WASM instance in Milestone 3; add it then, to `script-src`, and not
 * before — `'unsafe-eval'` itself must never appear.
 */

interface PolicyOptions {
    /** Extra `connect-src` sources — the dev server's HMR socket, and nothing else. */
    connect?: string[];
    /** `frame-ancestors` is ignored in a `<meta>` policy, so it is only emitted as a header. */
    frameAncestors: boolean;
}

function policy({ connect = [], frameAncestors }: PolicyOptions): string {
    const directives = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        `connect-src ${["'self'", ...connect].join(" ")}`,
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'"
    ];
    if (frameAncestors) {
        directives.push("frame-ancestors 'none'");
    }
    return `${directives.join("; ")};`;
}

/**
 * Dev-server origins the HMR socket may use. Vite connects to the page's own host, so this covers a
 * developer who types `localhost` as well as the `127.0.0.1` the e2e suite and the config use.
 */
function devConnectSources(port: number): string[] {
    return ["127.0.0.1", "localhost"].flatMap((host) => [`ws://${host}:${port}`, `wss://${host}:${port}`]);
}

export function contentSecurityPolicy(): Plugin {
    let serving = false;

    return {
        name: "note:csp",

        configResolved(config) {
            serving = config.command === "serve";
        },

        configureServer(server) {
            const port = server.config.server.port ?? 5173;
            const header = policy({ connect: devConnectSources(port), frameAncestors: true });
            server.middlewares.use((request, response, next) => {
                // Documents only. Setting it on module responses would be harmless but misleading:
                // a policy applies to the document that loaded the resource, never to the resource.
                if ((request.headers.accept ?? "").includes("text/html")) {
                    response.setHeader("Content-Security-Policy", header);
                }
                next();
            });
        },

        transformIndexHtml: {
            order: "post",
            handler(html) {
                if (serving) {
                    // Development already has the header, which is strictly more capable.
                    return html;
                }
                return {
                    html,
                    tags: [
                        {
                            tag: "meta",
                            attrs: {
                                "http-equiv": "Content-Security-Policy",
                                // `frame-ancestors` is ignored in a meta policy by specification, so
                                // clickjacking protection in production has to come from whatever
                                // serves this file — a header on the Fastify static route.
                                content: policy({ frameAncestors: false })
                            },
                            injectTo: "head-prepend"
                        }
                    ]
                };
            }
        }
    };
}
