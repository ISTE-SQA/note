import { describe, expect, it } from "vitest";
import { match, routes, url } from "../src/routes.js";

/**
 * The catalogue's two functions (ADR 0107).
 *
 * What the catalogue *says* is checked against a real server in
 * `packages/server/test/routes.integration.test.ts`. This is the smaller, faster half: that the URL a
 * caller gets out is the URL the copy will be asked for, and that a request can be looked back up.
 */

describe("building a URL", () => {
    it("fills the parameters and leaves the literals alone", () => {
        expect(url("containerRoots")).toBe("/api/containers/roots");
        expect(url("container", { id: "abc" })).toBe("/api/containers/abc");
        expect(url("containerChildren", { id: "abc" }, { limit: 200 })).toBe("/api/containers/abc/children?limit=200");
    });

    /**
     * The bug the catalogue exists for. `LocalStore` is keyed by `pathname + search`, so two callers
     * asking one question have to produce one string — and key order is how that went wrong without
     * anybody writing different code.
     */
    it("puts the query in a canonical order, whatever order it was given in", () => {
        const one = url("containerChildren", { id: "x" }, { limit: 200, after: "y" });
        const other = url("containerChildren", { id: "x" }, { after: "y", limit: 200 });
        expect(one).toBe(other);
        expect(one).toBe("/api/containers/x/children?after=y&limit=200");
    });

    it("leaves out what was not asked for, rather than serialising undefined", () => {
        // `?after=undefined` is a real request for a container called "undefined", and the server
        // will say so — at which point the copy holds a row nothing will ever ask for again.
        expect(url("containerChildren", { id: "x" }, { limit: 200, after: undefined })).toBe(
            "/api/containers/x/children?limit=200"
        );
        expect(url("containerChildren", { id: "x" }, {})).toBe("/api/containers/x/children");
    });

    it("encodes a parameter that would otherwise change the shape of the path", () => {
        expect(url("container", { id: "a/b" })).toBe("/api/containers/a%2Fb");
    });

    /** The wildcard is a path, so its slashes are structure rather than content. */
    it("keeps a wildcard's own slashes", () => {
        expect(url("pluginAssets", { id: "dev.note.document", rest: "assets/index-abc.js" })).toBe(
            "/api/plugins/dev.note.document/assets/assets/index-abc.js"
        );
    });

    it("refuses to build a path with a hole in it", () => {
        expect(() => url("container", { id: "" })).toThrow(/needs a id/);
    });
});

describe("matching a request back to a route", () => {
    it("finds the ordinary ones", () => {
        expect(match("GET", "/api/containers/abc/children")).toBe("containerChildren");
        expect(match("DELETE", "/api/containers/abc")).toBe("containerDelete");
        expect(match("POST", "/api/containers")).toBe("containerCreate");
    });

    /**
     * `/api/containers/roots` matches `/api/containers/:id` too, and filing the roots listing under
     * "a container whose id is the word roots" is the kind of wrong that produces an empty sidebar
     * and no error anywhere.
     */
    it("prefers the literal route over the one with a parameter", () => {
        expect(match("GET", "/api/containers/roots")).toBe("containerRoots");
        expect(match("GET", "/api/containers/batch")).toBe("containerBatch");
        expect(match("GET", "/api/plugins/runtime")).toBe("pluginRuntime");
        expect(match("GET", "/api/plugins/me")).toBe("pluginMe");
    });

    it("matches a wildcard across as many segments as it needs", () => {
        expect(match("GET", "/api/plugins/dev.note.document/assets/assets/index-abc.js")).toBe("pluginAssets");
    });

    it("tells the methods apart on one path", () => {
        expect(match("GET", "/api/containers/abc/crdt")).toBe("containerCrdt");
        expect(match("PUT", "/api/containers/abc/crdt")).toBe("containerCrdtSet");
    });

    it("answers nothing for a path the platform does not serve", () => {
        expect(match("GET", "/api/nonsense")).toBeUndefined();
        expect(match("GET", "/api/containers/abc/children/extra")).toBeUndefined();
        expect(match("GET", "/api/containers")).toBeUndefined(); // POST only
    });

    /**
     * A literal only wins where there is a literal route **for that method**. There is no
     * `PATCH /api/containers/roots`, so this is a request to rename a container called "roots" and
     * the server will 404 it — which is what the catalogue has to say too. It describes the platform,
     * not what a reader might have hoped the platform did.
     */
    it("resolves the way the server routes, not the way it reads", () => {
        expect(match("PATCH", "/api/containers/roots")).toBe("containerUpdate");
    });

    /** Every route can be built and then found again — the two halves agreeing across all 113. */
    it("round-trips every route in the catalogue", () => {
        for (const [name, route] of Object.entries(routes)) {
            const built = route.pattern
                .split("/")
                .map((segment) => (segment.startsWith(":") ? "sample" : segment === "*" ? "a/wildcard/path" : segment))
                .join("/");
            expect(match(route.method, built), `${route.method} ${route.pattern}`).toBe(name);
        }
    });
});
