import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/logger.js";

/**
 * The log file's mode. It carries the account's email, profile paths and the server's address, so it
 * is kept to this account the way `session.json` is — including a log an older build already wrote.
 */

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "note-logger-"));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("the log file", () => {
    it("is made readable by this account only", () => {
        const file = join(root, "logs", "desktop.log");
        createLogger({ level: "info", file, console: false }).info("hello");

        expect(statSync(join(root, "logs")).mode & 0o777).toBe(0o700);
        expect(statSync(file).mode & 0o777).toBe(0o600);
    });

    it("is tightened when an older build left it open", () => {
        const file = join(root, "logs", "desktop.log");
        mkdirSync(join(root, "logs"), { mode: 0o755 });
        writeFileSync(file, "");
        chmodSync(file, 0o644);

        createLogger({ level: "info", file, console: false });

        expect(statSync(join(root, "logs")).mode & 0o777).toBe(0o700);
        expect(statSync(file).mode & 0o777).toBe(0o600);
    });
});
