import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { toAst } from "@note/editor-model";
import { describe, expect, it } from "vitest";
import { decodeText, fenced, textFormat } from "../src/lib/text";

/** Which files the text viewer draws, and how. */
describe("textFormat", () => {
    it("renders markdown by name or by type", () => {
        expect(textFormat("application/octet-stream", "README.md")).toEqual({ kind: "markdown" });
        expect(textFormat("", "notes.MARKDOWN")).toEqual({ kind: "markdown" });
        expect(textFormat("text/markdown; charset=utf-8", "attachment")).toEqual({ kind: "markdown" });
    });

    it("highlights source by its extension, whatever the browser typed it as", () => {
        expect(textFormat("", "main.py")).toEqual({ kind: "code", language: "Python" });
        expect(textFormat("application/octet-stream", "lib.rs")).toEqual({ kind: "code", language: "Rust" });
        expect(textFormat("text/plain", "config.yaml")).toEqual({ kind: "code", language: "YAML" });
        expect(textFormat("application/json", "package.json")).toEqual({ kind: "code", language: "JSON" });
        expect(textFormat("", "App.kt")).toEqual({ kind: "code", language: "Kotlin" });
        expect(textFormat("", "query.sql")).toEqual({ kind: "code", language: "SQL" });
    });

    /** Chrome calls a `.ts` file an MPEG transport stream. */
    it("takes video/mp2t on a .ts for TypeScript", () => {
        expect(textFormat("video/mp2t", "index.ts")).toEqual({ kind: "code", language: "TypeScript" });
    });

    it("knows files by their whole name", () => {
        expect(textFormat("", "Dockerfile")).toEqual({ kind: "code", language: "Dockerfile" });
        expect(textFormat("", "CMakeLists.txt")).toEqual({ kind: "code", language: "CMake" });
        expect(textFormat("", "LICENSE")).toEqual({ kind: "plain" });
    });

    it("falls back to the type when the name says nothing", () => {
        expect(textFormat("application/xml", "attachment")).toEqual({ kind: "code", language: "XML" });
        expect(textFormat("application/vnd.api+json", "data")).toEqual({ kind: "code", language: "JSON" });
        expect(textFormat("text/x-shellscript", "run")).toEqual({ kind: "code", language: "Shell" });
        expect(textFormat("text/csv", "export")).toEqual({ kind: "plain" });
    });

    it("shows text and logs as they are", () => {
        expect(textFormat("text/plain", "notes.txt")).toEqual({ kind: "plain" });
        expect(textFormat("application/octet-stream", "server.log")).toEqual({ kind: "plain" });
    });

    it("leaves binary files to their own viewers or the card", () => {
        expect(textFormat("image/svg+xml", "logo.svg")).toBeUndefined();
        expect(textFormat("video/mp4", "clip.mp4")).toBeUndefined();
        expect(textFormat("application/pdf", "paper.pdf")).toBeUndefined();
        expect(textFormat("application/zip", "src.zip")).toBeUndefined();
        expect(textFormat("application/octet-stream", "blob.bin")).toBeUndefined();
        expect(
            textFormat("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx")
        ).toBeUndefined();
    });

    /** The language is handed to `CodeBlock`, which finds the grammar by this name. */
    it("names only languages the highlighter has a grammar for", () => {
        const names = [
            "a.js",
            "a.jsx",
            "a.ts",
            "a.tsx",
            "a.json",
            "a.jsonld",
            "a.yaml",
            "a.toml",
            "a.ini",
            "a.py",
            "a.sh",
            "a.ps1",
            "a.css",
            "a.scss",
            "a.sass",
            "a.less",
            "a.html",
            "a.vue",
            "a.xml",
            "a.sql",
            "a.go",
            "a.rs",
            "a.java",
            "a.kt",
            "a.gradle",
            "a.scala",
            "a.c",
            "a.cpp",
            "a.cs",
            "a.fs",
            "a.swift",
            "a.mm",
            "a.php",
            "a.rb",
            "a.pl",
            "a.lua",
            "a.r",
            "a.jl",
            "a.dart",
            "a.hs",
            "a.clj",
            "a.cljs",
            "a.erl",
            "a.ml",
            "a.elm",
            "a.proto",
            "a.tex",
            "a.diff",
            "a.cmake",
            "a.tcl",
            "a.vb",
            "a.vbs",
            "a.pas",
            "a.f90",
            "a.vhd",
            "a.sv",
            "a.ttl",
            "a.sparql",
            "a.feature",
            "a.pug",
            "a.coffee",
            "a.nginx",
            "a.wat",
            "a.j2",
            "Dockerfile",
            "Jenkinsfile",
            "Gemfile",
            "PKGBUILD"
        ];
        for (const name of names) {
            const format = textFormat("", name);
            expect(format?.kind, name).toBe("code");
            const language = format?.kind === "code" ? format.language : "";
            expect(LanguageDescription.matchLanguageName(languages, language, true)?.name, name).toBe(language);
            // …and survives the trip through the fence `TextViewer` wraps it in, spaces and `#` and all.
            const [block] = toAst(fenced("x", language)).blocks;
            expect(block?.kind === "code" ? block.language : undefined, name).toBe(language);
        }
    });
});

describe("decodeText", () => {
    const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

    it("decodes UTF-8 whole when it fits", () => {
        expect(decodeText(encode("grüße\nzwei"))).toEqual({ text: "grüße\nzwei", truncated: false });
    });

    it("cuts at the limit, back to the last whole line", () => {
        expect(decodeText(encode("one\ntwo\nthree\n"), 10)).toEqual({ text: "one\ntwo", truncated: true });
    });

    it("refuses bytes with a NUL in them", () => {
        expect(decodeText(new Uint8Array([0x47, 0x00, 0x11, 0x10]).buffer)).toBeUndefined();
    });

    it("reads UTF-16 by its byte-order mark", () => {
        const bytes = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
        expect(decodeText(bytes.buffer)?.text).toBe("hi");
    });
});

describe("fenced", () => {
    it("opens with a fence longer than any run of backticks inside", () => {
        expect(fenced("x = 1", "Python")).toBe("```Python\nx = 1\n```");
        expect(fenced("a ```` b", "Markdown")).toBe("`````Markdown\na ```` b\n`````");
    });
});
