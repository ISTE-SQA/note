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
 *   for object URLs, which is how the file plugin shows a blob it has read through the platform.
 *   Object *storage* is deliberately absent: no byte ever travels between the browser and the bucket,
 *   in either direction, so there is no origin here to name (ADR 0005).
 *
 * - **`media-src blob:`** — a video being uploaded is read from an object URL by a `<video>` in this
 *   page: once to measure it and take the still that stands in for it (`plugins/file`, `video.ts`), and
 *   once to draw it faded where it is about to land in a document while it uploads. Everything else a
 *   player plays is the platform's own `/api/blobs/…/content`, which `'self'` already covers — that is
 *   how a video seeks, by `Range`, without ever being in this tab's memory whole.
 *
 * - **`font-src data:`** — the same Vite inlining threshold applies to fonts in a plugin's bundle,
 *   and the plugin's build is not ours to configure per plugin.
 *
 * - **`connect-src` and the dev origin** — Vite's HMR socket. `'self'` already covers a `ws:` URL on
 *   the page's own origin in current browsers, but the dev origins are named explicitly rather than
 *   trusting that, and they are named, not `*`.
 *
 * - **`script-src 'wasm-unsafe-eval'`** — the client is a Loro peer as of Milestone 3, and Loro is a
 *   WASM module. `loro-crdt`'s browser build compiles it with `new WebAssembly.Module(bytes)`, which
 *   is a synchronous compile and therefore governed by `script-src`; without this token the shell
 *   cannot open a single document. It permits WebAssembly compilation and instantiation and nothing
 *   else — in particular it does not re-enable `eval` or `new Function` for JavaScript, which is the
 *   whole reason this token exists separately.
 *
 * - **`frame-src 'self'`** — the sandbox (ADR 0225): `public/sandbox/frame.html`, the page a plugin
 *   runs code over untrusted bytes in (an Office document's renderer), framed with
 *   `sandbox="allow-scripts"` and carrying a stricter policy of its own. It has to be a page of its own
 *   rather than a `srcdoc`, because a `srcdoc` frame inherits *this* policy, and what runs in there
 *   needs a `blob:` worker this page deliberately refuses. `'self'` admits nothing a plugin could not
 *   already reach — plugin code runs on this origin — and the platform's own answers are not pages: the
 *   asset proxy will not serve HTML, and a blob carries `sandbox; default-src 'none'`. A mail's frame is
 *   a `srcdoc`, which `frame-src` never governed.
 *
 * There is deliberately **no** `'unsafe-eval'`, and there never will be: it would hand every plugin in
 * the page a string-to-code path, which is precisely what D4's isolation claim rests on not existing.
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
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        `connect-src ${["'self'", ...connect].join(" ")}`,
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "font-src 'self' data:",
        "frame-src 'self'",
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
            const header = policy({
                connect: devConnectSources(port),
                frameAncestors: true
            });
            server.middlewares.use((request, response, next) => {
                // Documents only. Setting it on module responses would be harmless but misleading:
                // a policy applies to the document that loaded the resource, never to the resource.
                // Not the sandbox, whose own policy is the point of it (ADR 0225): this one as a
                // header would be enforced beside it and refuse the worker it exists to allow.
                if ((request.headers.accept ?? "").includes("text/html") && !request.url?.startsWith("/sandbox/")) {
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
