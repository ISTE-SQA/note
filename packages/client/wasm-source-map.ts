import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { isFileServingAllowed, type Plugin } from "vite";

/** The one custom section this removes. Everything else in the module is left exactly as published. */
const sectionName = "sourceMappingURL";

/**
 * Strips the `sourceMappingURL` custom section out of the WebAssembly the shell serves.
 *
 * `loro-crdt`'s published `loro_wasm_bg.wasm` ends with a custom section naming
 * `https://unpkg.com/loro-crdt-map@<version>/browser/loro_wasm_bg.wasm.map`. Nothing in the
 * application reads it — the browser's developer tools do, by themselves, the moment the module is
 * compiled — and that fetch is cross-origin, so `connect-src 'self'` (D4, `csp.ts`) refuses it and
 * says so. Every document that opens a Loro peer therefore printed a policy violation naming a CDN,
 * which reads exactly like the shell phoning home: the one thing that directive exists to prevent,
 * and a sentence nobody should have to re-diagnose. A document full of embeds printed one per host.
 *
 * Naming `unpkg.com` in `connect-src` instead is not on the table. That list being free of origins we
 * do not serve is the whole of the isolation claim, and a dependency's source map is not a reason to
 * open one.
 *
 * A custom section is metadata by definition — the specification requires implementations to ignore
 * sections whose names they do not know — so dropping one cannot change how the module behaves. The
 * bytes are otherwise untouched, `producers` included.
 *
 * Applied in development as well as in the build, because the CSP is (`csp.ts`) and a console that is
 * only clean in production is a console nobody reads.
 */
export function wasmSourceMap(): Plugin {
    let root = process.cwd();
    return {
        name: "note:wasm-source-map",
        configResolved(config) {
            root = config.root;
        },
        configureServer(server) {
            /*
             * Registered without the deferring `return`, so it sits **ahead** of the static handler
             * that would otherwise stream the file off disk untouched.
             *
             * It resolves the path the same two ways that handler does — `/@fs/` for anything outside
             * the project root, which is where a hoisted `node_modules` lands, and root-relative for
             * anything inside it — and falls through whenever that does not name a file, so a URL
             * shaped in some third way is served by Vite exactly as before.
             *
             * And it asks the same question that handler asks before reading: `server.fs` is Vite's
             * allow-list, strict by default, and sitting ahead of the handler that consults it is not
             * a licence to skip it. Without the check `/@fs/` was any `.wasm` on the disk and a
             * root-relative URL could `..` out of the project — dev only, loopback only, `.wasm` only,
             * and still a hole the static handler does not have.
             */
            server.middlewares.use((request, response, next) => {
                const url = request.url?.split(/[?#]/)[0];
                if (!url?.endsWith(".wasm")) {
                    next();
                    return;
                }
                const path = url.startsWith("/@fs/") ? url.slice("/@fs".length) : resolve(root, `.${url}`);
                const inRoot = path.startsWith(resolve(root) + sep);
                if (!(url.startsWith("/@fs/") || inRoot) || !isFileServingAllowed(path, server)) {
                    next();
                    return;
                }
                let isFile: boolean;
                try {
                    isFile = statSync(path).isFile();
                } catch {
                    isFile = false;
                }
                if (!isFile) {
                    next();
                    return;
                }
                const bytes = withoutSourceMappingSection(readFileSync(path));
                response.setHeader("Content-Type", "application/wasm");
                response.setHeader("Content-Length", bytes.byteLength);
                response.end(bytes);
            });
        },
        generateBundle(_options, bundle) {
            for (const output of Object.values(bundle)) {
                if (
                    output.type === "asset" &&
                    output.fileName.endsWith(".wasm") &&
                    output.source instanceof Uint8Array
                ) {
                    output.source = withoutSourceMappingSection(output.source);
                }
            }
        }
    };
}

/**
 * Returns the module without its `sourceMappingURL` section, or unchanged if it has none.
 *
 * Walks the top-level section list — a one-byte id, a LEB128 length, and that many bytes — which is
 * all the parsing this needs: the section being removed is at the end, but nothing here depends on
 * that, and a module whose header is not WebAssembly's is handed back untouched rather than guessed
 * at.
 */
function withoutSourceMappingSection(module: Uint8Array): Uint8Array {
    const header = [0x00, 0x61, 0x73, 0x6d];
    if (module.length < 8 || !header.every((byte, index) => module[index] === byte)) {
        return module;
    }
    for (let offset = 8; offset < module.length;) {
        const id = module[offset];
        const { value: length, next: payload } = leb128(module, offset + 1);
        const end = payload + length;
        if (end > module.length) {
            return module;
        }
        if (id === 0) {
            const { value: nameLength, next: name } = leb128(module, payload);
            if (new TextDecoder().decode(module.subarray(name, name + nameLength)) === sectionName) {
                const stripped = new Uint8Array(module.length - (end - offset));
                stripped.set(module.subarray(0, offset));
                stripped.set(module.subarray(end), offset);
                return stripped;
            }
        }
        offset = end;
    }
    return module;
}

/** One unsigned LEB128 integer, and where the bytes after it start. */
function leb128(bytes: Uint8Array, offset: number): { value: number; next: number } {
    let value = 0;
    let shift = 0;
    let next = offset;
    for (;;) {
        const byte = bytes[next++] ?? 0;
        value += (byte & 0x7f) * 2 ** shift;
        if ((byte & 0x80) === 0) {
            return { value, next };
        }
        shift += 7;
    }
}
