import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { describe, expect, it } from "vitest";
import type { Logger } from "../src/logger.js";
import { watchRenderer } from "../src/renderer-log.js";

function harness() {
    const contents = new EventEmitter();
    const lines: { level: string; fields: Record<string, unknown>; message?: string }[] = [];
    const record =
        (level: string) =>
        (fields: Record<string, unknown> | string, message?: string): void =>
            void lines.push({ level, fields: typeof fields === "string" ? {} : fields, message });
    const log: Logger = { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") };
    watchRenderer({ webContents: contents } as unknown as BrowserWindow, log, () => 1234);
    const say = (level: string, message: string) =>
        contents.emit("console-message", {
            level,
            message,
            lineNumber: 7,
            sourceId: "http://127.0.0.1:4711/assets/a.js?x=1"
        });
    return { contents, lines, say };
}

describe("what a window says, in the log", () => {
    it("copies the shell's launch line, parsed, with the main process's clock", () => {
        const { lines, say } = harness();
        say("info", '[note:boot] {"marks":{"session":900,"content":10400}}');

        expect(lines).toEqual([
            {
                level: "info",
                fields: { sinceLaunchMs: 1234, boot: { marks: { session: 900, content: 10400 } } },
                message: "the shell's launch"
            }
        ]);
    });

    it("keeps warnings and errors, by path, and nothing quieter", () => {
        const { lines, say } = harness();
        say("info", "[note] something chatty");
        say("warning", "[note] could not load the plugin registry");
        say("error", "[note] boom");

        expect(lines.map((line) => [line.level, line.fields.text, line.fields.source])).toEqual([
            ["warn", "[note] could not load the plugin registry", "/assets/a.js"],
            ["error", "[note] boom", "/assets/a.js"]
        ]);
    });

    it("stops copying a renderer that will not stop warning", () => {
        const { lines, say } = harness();
        for (let index = 0; index < 500; index += 1) {
            say("warning", `retry ${index}`);
        }
        expect(lines).toHaveLength(60);
    });

    it("dates the page's own milestones on the launch clock", () => {
        const { contents, lines } = harness();
        contents.emit("dom-ready");
        contents.emit(
            "did-fail-load",
            {},
            -105,
            "ERR_NAME_NOT_RESOLVED",
            "http://127.0.0.1:4711/?__note_desktop=secret",
            true
        );

        expect(lines[0]).toMatchObject({ fields: { sinceLaunchMs: 1234 }, message: "the window's document is ready" });
        // Never the launch secret, which rides on the first navigation's query.
        expect(lines[1]!.fields).toMatchObject({ code: -105, path: "/" });
        expect(JSON.stringify(lines[1])).not.toContain("secret");
    });
});
