import { extensionOf } from "./config";

/**
 * How a text file is drawn in its own pane: rendered markdown, highlighted source, or preformatted text.
 *
 * `language` is a name `@codemirror/language-data` knows (`LanguageDescription.matchLanguageName`),
 * because the highlighting is the one every fenced block in the product already has (`CodeBlock.vue`
 * in `@note/editor-document/render`) — the same grammars, loaded one at a time on demand, and the
 * same `cm-note-*` token classes, whose colours the shell sets for light and dark.
 */
export type TextFormat = { kind: "markdown" } | { kind: "code"; language: string } | { kind: "plain" };

/** What is shown of a text file. Past this the view says so and offers the download for the rest. */
export const TEXT_PREVIEW_BYTES = 256 * 1000;

/**
 * Past this the bytes are not fetched at all. The blob API reads a file whole — there is no range
 * read for a plugin — so a 300 MB log would be 300 MB in this tab to show its first 256 kB.
 */
export const TEXT_FETCH_BYTES = 8 * 1000 * 1000;

const markdownExtensions = new Set(["md", "markdown", "mkd", "mdown", "mdx"]);

/**
 * Extensions, to language-data names. Curated rather than read off language-data's own extension
 * lists, which claim `.m` three ways, `.v` twice and `.1`–`.9` for troff; and synchronous, so the
 * decision is made before anything is loaded. `test/text-format.test.ts` checks every name resolves.
 */
const codeExtensions: Record<string, string> = {
    js: "JavaScript",
    mjs: "JavaScript",
    cjs: "JavaScript",
    jsx: "JSX",
    ts: "TypeScript",
    mts: "TypeScript",
    cts: "TypeScript",
    tsx: "TSX",
    json: "JSON",
    jsonc: "JSON",
    json5: "JSON",
    map: "JSON",
    jsonld: "JSON-LD",
    yaml: "YAML",
    yml: "YAML",
    toml: "TOML",
    ini: "Properties files",
    properties: "Properties files",
    cfg: "Properties files",
    conf: "Properties files",
    py: "Python",
    pyw: "Python",
    pyi: "Python",
    sh: "Shell",
    bash: "Shell",
    zsh: "Shell",
    ksh: "Shell",
    ps1: "PowerShell",
    psm1: "PowerShell",
    css: "CSS",
    scss: "SCSS",
    sass: "Sass",
    less: "LESS",
    html: "HTML",
    htm: "HTML",
    xhtml: "HTML",
    vue: "Vue",
    xml: "XML",
    xsd: "XML",
    xsl: "XML",
    xslt: "XML",
    plist: "XML",
    csproj: "XML",
    pom: "XML",
    sql: "SQL",
    go: "Go",
    rs: "Rust",
    java: "Java",
    kt: "Kotlin",
    kts: "Kotlin",
    gradle: "Groovy",
    groovy: "Groovy",
    scala: "Scala",
    c: "C",
    h: "C",
    cpp: "C++",
    cc: "C++",
    cxx: "C++",
    hpp: "C++",
    hh: "C++",
    hxx: "C++",
    ino: "C",
    cs: "C#",
    fs: "F#",
    swift: "Swift",
    mm: "Objective-C++",
    php: "PHP",
    rb: "Ruby",
    pl: "Perl",
    pm: "Perl",
    lua: "Lua",
    r: "R",
    jl: "Julia",
    dart: "Dart",
    hs: "Haskell",
    clj: "Clojure",
    cljs: "ClojureScript",
    erl: "Erlang",
    ml: "OCaml",
    mli: "OCaml",
    elm: "Elm",
    proto: "ProtoBuf",
    tex: "LaTeX",
    ltx: "LaTeX",
    diff: "diff",
    patch: "diff",
    dockerfile: "Dockerfile",
    cmake: "CMake",
    tcl: "Tcl",
    vb: "VB.NET",
    vbs: "VBScript",
    pas: "Pascal",
    f90: "Fortran",
    f95: "Fortran",
    vhd: "VHDL",
    vhdl: "VHDL",
    sv: "SystemVerilog",
    ttl: "Turtle",
    sparql: "SPARQL",
    feature: "Gherkin",
    pug: "Pug",
    coffee: "CoffeeScript",
    nginx: "Nginx",
    wat: "WebAssembly",
    j2: "Jinja",
    jinja: "Jinja"
};

/** Files known by their whole name, which have no extension or one that says nothing. */
const codeFilenames: Record<string, string> = {
    dockerfile: "Dockerfile",
    containerfile: "Dockerfile",
    "cmakelists.txt": "CMake",
    jenkinsfile: "Groovy",
    gemfile: "Ruby",
    rakefile: "Ruby",
    pkgbuild: "Shell",
    ".bashrc": "Shell",
    ".zshrc": "Shell",
    ".profile": "Shell",
    ".editorconfig": "Properties files",
    ".gitconfig": "Properties files",
    ".npmrc": "Properties files"
};

/** Text with no grammar worth loading: shown as it is, wrapped. */
const plainExtensions = new Set([
    "txt",
    "text",
    "log",
    "out",
    "err",
    "csv",
    "tsv",
    "env",
    "gitignore",
    "gitattributes",
    "dockerignore",
    "lock",
    "rst",
    "adoc",
    "srt",
    "vtt",
    "nfo",
    "readme"
]);

const plainFilenames = new Set([
    "readme",
    "license",
    "licence",
    "copying",
    "authors",
    "changelog",
    "makefile",
    "notice"
]);

/** By MIME type, for a file whose name says nothing — a mail attachment called `attachment`. */
const codeTypes: Record<string, string> = {
    "application/json": "JSON",
    "application/ld+json": "JSON-LD",
    "application/javascript": "JavaScript",
    "application/x-javascript": "JavaScript",
    "text/javascript": "JavaScript",
    "application/typescript": "TypeScript",
    "text/typescript": "TypeScript",
    "application/xml": "XML",
    "text/xml": "XML",
    "text/html": "HTML",
    "application/xhtml+xml": "HTML",
    "text/css": "CSS",
    "application/yaml": "YAML",
    "application/x-yaml": "YAML",
    "text/yaml": "YAML",
    "text/x-yaml": "YAML",
    "application/toml": "TOML",
    "application/sql": "SQL",
    "text/x-sql": "SQL",
    "application/x-sh": "Shell",
    "application/x-shellscript": "Shell",
    "text/x-shellscript": "Shell",
    "text/x-sh": "Shell",
    "text/x-python": "Python",
    "application/x-python": "Python",
    "text/x-java": "Java",
    "text/x-java-source": "Java",
    "text/x-c": "C",
    "text/x-csrc": "C",
    "text/x-chdr": "C",
    "text/x-c++src": "C++",
    "text/x-go": "Go",
    "text/rust": "Rust",
    "text/x-rust": "Rust",
    "text/x-kotlin": "Kotlin",
    "text/x-diff": "diff",
    "text/x-patch": "diff"
};

const markdownTypes = new Set(["text/markdown", "text/x-markdown"]);

/**
 * Types that mean the bytes are *not* text, whatever the name says. `video/mp2t` is missing on
 * purpose: it is what a browser calls a `.ts` file, which is far more often TypeScript than an MPEG
 * transport stream. If it was the stream after all, {@link decodeText} finds the NULs and the view
 * falls back to the card with the download.
 */
function binaryType(type: string): boolean {
    return (
        (type.startsWith("video/") && type !== "video/mp2t") ||
        type.startsWith("image/") ||
        type.startsWith("audio/") ||
        type.startsWith("font/") ||
        type === "application/pdf" ||
        type === "application/zip" ||
        type.startsWith("application/vnd.openxmlformats-") ||
        type.startsWith("application/vnd.ms-") ||
        type.startsWith("application/vnd.oasis.opendocument")
    );
}

/**
 * Which way a file is drawn as text, or `undefined` when it is not text. By name first — a browser
 * types most source files as nothing at all, and `.ts` as video — and by type second.
 */
export function textFormat(contentType: string, filename = ""): TextFormat | undefined {
    const type = contentType.split(";", 1)[0]!.trim().toLowerCase();
    if (binaryType(type)) {
        return undefined;
    }
    const name = (filename.trim().split(/[\\/]/).pop() ?? "").toLowerCase();
    const extension = extensionOf(name);

    if ((extension && markdownExtensions.has(extension)) || markdownTypes.has(type)) {
        return { kind: "markdown" };
    }
    const byName = codeFilenames[name] ?? (extension ? codeExtensions[extension] : undefined);
    if (byName) {
        return { kind: "code", language: byName };
    }
    if (plainFilenames.has(name) || (extension && plainExtensions.has(extension))) {
        return { kind: "plain" };
    }
    const byType = codeTypes[type] ?? (type.endsWith("+json") ? "JSON" : type.endsWith("+xml") ? "XML" : undefined);
    if (byType) {
        return { kind: "code", language: byType };
    }
    return type.startsWith("text/") ? { kind: "plain" } : undefined;
}

export interface DecodedText {
    text: string;
    /** Whether the bytes went on past {@link TEXT_PREVIEW_BYTES} and only the start is in `text`. */
    truncated: boolean;
}

/**
 * The bytes as text, or `undefined` when they are not text after all.
 *
 * UTF-8 unless a byte-order mark says UTF-16, and lenient: a stray invalid byte is a replacement
 * character rather than a file that cannot be shown. A NUL in the first few kilobytes is the
 * ordinary test for binary, and it is what tells a `.ts` that is a video from one that is code.
 *
 * Cut at `limit` bytes and then back to the last line break, so the view ends on a whole line rather
 * than half a character or half a token.
 */
export function decodeText(buffer: ArrayBuffer, limit = TEXT_PREVIEW_BYTES): DecodedText | undefined {
    const bytes = new Uint8Array(buffer);
    let encoding = "utf-8";
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        encoding = "utf-16le";
    } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        encoding = "utf-16be";
    } else if (bytes.subarray(0, 8192).includes(0)) {
        return undefined;
    }
    const truncated = bytes.byteLength > limit;
    let text = new TextDecoder(encoding).decode(truncated ? bytes.subarray(0, limit) : bytes);
    if (truncated) {
        const lastBreak = text.lastIndexOf("\n");
        if (lastBreak > 0) {
            text = text.slice(0, lastBreak);
        }
    }
    return { text, truncated };
}

/**
 * Source as a fenced markdown block, which is how it reaches `CodeBlock` (as `CodeView` in the shell
 * does for a document's fences). The fence is one backtick longer than the longest run inside, so a
 * markdown file shown as source, or a template full of backticks, cannot close it early.
 */
export function fenced(code: string, language: string): string {
    const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `${fence}${language}\n${code}\n${fence}`;
}
