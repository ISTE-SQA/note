import type * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import { shellRequestPath } from "../src/shell-source.js";

/**
 * The shell's request paths, with `node:path` answering **as it does on Windows**.
 *
 * `path.normalize("/")` is `"\\"` there. The shell source normalised URL paths with it, so the request
 * for the shell itself stopped being `"/"`, resolved to the cache directory, and was read as a file:
 * six `EISDIR: illegal operation on a directory, read` failures for `url: "/"` in a user's log, on a
 * launch whose server was unreachable. A URL path is POSIX everywhere; only the platform-independent
 * half of `node:path` may touch one.
 */

vi.mock("node:path", async (importOriginal) => {
    const actual = await importOriginal<typeof NodePath>();
    // The platform's own functions become Windows'; `posix` and `win32` stay what they say they are.
    return { ...actual, default: { ...actual, normalize: actual.win32.normalize }, normalize: actual.win32.normalize };
});

describe("a shell request path, on Windows", () => {
    it("is the shell for the root", () => {
        expect(shellRequestPath("/")).toBe("/index.html");
        expect(shellRequestPath("/?reload=1")).toBe("/index.html");
    });

    it("keeps forward slashes, which the cache and every comparison are keyed by", () => {
        expect(shellRequestPath("/assets/app-abc123.js")).toBe("/assets/app-abc123.js");
        expect(shellRequestPath("/src/styles.css?inline")).toBe("/src/styles.css?inline");
    });

    it("cannot climb above the root", () => {
        expect(shellRequestPath("/assets/../../secret")).toBe("/secret");
    });
});
