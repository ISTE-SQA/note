import { ApiClient, ApiRequestError } from "@/lib/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Container operations from the client's side (ADR 0138).
 *
 * **Every container operation is the socket's, in a browser.** Not one goes through `fetch`, and the
 * assertion that would silently pass if that broke is `fetch` never being called — so that is what is
 * checked, call by call.
 *
 * **Without a socket the route is HTTP's**, which is the desktop window talking to its own origin, and
 * the URL is the catalogue's to the byte, because the copy behind that origin is keyed by it.
 *
 * **A refusal is an answer, and an unreachable server is "Cannot reach the server".** A 4xx in a frame
 * and a refusal before anything ran both become the same `ApiRequestError` the identical HTTP call
 * produces, and no failure is ever retried over `fetch`.
 *
 * **An unchanged read is not sent twice** (ADR 0216): the tab keeps the entity tag, offers it back,
 * and draws a `304` from what it holds.
 */

const fetchMock = vi.fn();

beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(
        async () =>
            new Response(JSON.stringify({ from: "http" }), {
                status: 200,
                headers: { "content-type": "application/json" }
            })
    );
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

/** Errors shaped like the connection's, without importing the connection module. */
function unavailable(reason: string, retryable: boolean): Error {
    const error = new Error(reason);
    error.name = "SocketUnavailable";
    Object.defineProperty(error, "retryable", { value: retryable, enumerable: true });
    return error;
}

function refusal(code: string, message: string): Error {
    const error = new Error(message);
    error.name = "SocketRefusal";
    Object.defineProperty(error, "code", { value: code, enumerable: true });
    return error;
}

function clientWith(socket?: ReturnType<typeof vi.fn>): ApiClient {
    const api = new ApiClient(socket ? { socket: socket as never } : {});
    api.setSession({ accessToken: "token", expiresIn: 3600 } as never);
    return api;
}

const ok = (body: unknown, etag?: string) => ({ status: 200, body, ...(etag && { etag }) });

describe("container operations over the socket", () => {
    it("names the operation and carries what the route would read, and never asks the network", async () => {
        const socket = vi.fn().mockResolvedValue({ status: 201, body: { id: "made" } });
        const api = clientWith(socket);

        await expect(api.createContainer({ type: "directory", parentId: "parent" })).resolves.toEqual({ id: "made" });
        expect(socket).toHaveBeenCalledWith(
            "containerCreate",
            {
                params: undefined,
                query: undefined,
                body: { type: "directory", parentId: "parent" },
                ifNoneMatch: undefined
            },
            undefined
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("sends a query as the strings a URL would carry, leaving out what a URL would leave out", async () => {
        const socket = vi.fn().mockResolvedValue(ok({ items: [], nextCursor: null }));
        const api = clientWith(socket);

        await api.listChildren("abc", { limit: 200, sort: "tree", dir: "asc", query: "x" });

        expect(socket.mock.calls[0]![1]).toMatchObject({ params: { id: "abc" }, query: { limit: "200", query: "x" } });
    });

    it("puts every container operation on the socket", async () => {
        const socket = vi
            .fn()
            .mockImplementation(async (op: string) =>
                op === "containerDelete" || op === "containerAclSet"
                    ? { status: 204, body: undefined }
                    : ok({ items: [], text: "", names: [], allowed: true, result: null })
            );
        const api = clientWith(socket);

        await api.listRoots();
        await api.getContainer("a");
        await api.listChildren("a");
        await api.getContainers(["a", "b"]);
        await api.readContent("a");
        await api.readContents(["a"]);
        await api.canEmbed("a", "b");
        await api.listContainerBlobs("a");
        await api.trash({ limit: 10 });
        await api.listShares();
        await api.containerSharing("a");
        await api.containerSecretNames("a");
        await api.createContainer({ type: "directory", parentId: "p" });
        await api.updateContainer("a", { title: "t" });
        await api.moveContainer("a", { parentId: "p" });
        await api.copyContainer("a", { parentId: "p" } as never);
        await api.deleteContainer("a");
        await api.restoreContainer("a");
        await api.purgeContainer("a");
        await api.emptyTrash();
        await api.setContainerGrants("a", []);
        await api.leaveShare("a");
        await api.createExport("a");
        await api.searchUpstream("a", { q: "x" } as never);
        await api.mirrorUpstream("a", { locator: "x" } as never);
        await api.callPlugin("dev.note.mail", { containerId: "a", action: "send" });

        expect(socket.mock.calls.map((call) => call[0])).toEqual([
            "containerRoots",
            "container",
            "containerChildren",
            "containerBatch",
            "containerContent",
            "containerContents",
            "containerCanEmbed",
            "containerBlobs",
            "containerTrash",
            "containerShares",
            "containerSharing",
            "containerSecretsStatus",
            "containerCreate",
            "containerUpdate",
            "containerMoveCreate",
            "containerCopyCreate",
            "containerDelete",
            "containerRestoreCreate",
            "containerPurgeCreate",
            "containerTrashEmpty",
            "containerAclSet",
            "containerAclLeave",
            "containerExportCreate",
            "containerSearchCreate",
            "containerMirrorCreate",
            "pluginRpcCreate"
        ]);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("leaves what is not a container operation on HTTP", async () => {
        const socket = vi.fn();
        const api = clientWith(socket);

        await api.listViewGroups();
        await api.request("/api/auth/logout", { method: "POST", skipAuth: true });

        expect(socket).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("turns a refusal by the route into the error the identical HTTP call produces", async () => {
        const socket = vi
            .fn()
            .mockResolvedValue({ status: 403, body: { error: { code: "forbidden", message: "Not yours" } } });
        const api = clientWith(socket);

        const failure = await api.createContainer({ type: "directory", parentId: "p" }).catch((error) => error);

        expect(failure).toBeInstanceOf(ApiRequestError);
        expect((failure as ApiRequestError).code).toBe("forbidden");
        expect((failure as ApiRequestError).status).toBe(403);
        expect((failure as ApiRequestError).message).toBe("Not yours");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("turns a refusal before anything ran into the same error, with the status it stands for", async () => {
        const socket = vi.fn().mockRejectedValue(refusal("bad_request", "Request validation failed"));
        const api = clientWith(socket);

        const failure = await api.createContainer({ type: "directory", parentId: "p" }).catch((error) => error);

        expect((failure as ApiRequestError).code).toBe("bad_request");
        expect((failure as ApiRequestError).status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("answers a 204 with nothing, as the delete route does", async () => {
        const socket = vi.fn().mockResolvedValue({ status: 204, body: undefined });
        await expect(clientWith(socket).deleteContainer("abc")).resolves.toBeUndefined();
    });

    it("says it cannot reach the server, and never tries `fetch`, whatever the socket's trouble", async () => {
        for (const error of [unavailable("the server could not be reached", true), unavailable("dropped", false)]) {
            const socket = vi.fn().mockRejectedValue(error);
            const failure = await clientWith(socket)
                .createContainer({ type: "directory", parentId: "p" })
                .catch((caught) => caught);
            expect((failure as ApiRequestError).code).toBe("network");
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refreshes a credential the socket was refused for, and asks once more", async () => {
        fetchMock.mockImplementation(
            async () =>
                new Response(JSON.stringify({ accessToken: "fresh", expiresIn: 900, user: {} }), {
                    status: 200,
                    headers: { "content-type": "application/json" }
                })
        );
        const socket = vi
            .fn()
            .mockRejectedValueOnce(refusal("unauthorized", "This connection's credential has expired"))
            .mockResolvedValueOnce(ok({ id: "a" }));
        const api = clientWith(socket);

        await expect(api.getContainer("a")).resolves.toEqual({ id: "a" });
        expect(socket).toHaveBeenCalledTimes(2);
        // The one HTTP call is the refresh, which is sign-in and stays HTTP's.
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(String(fetchMock.mock.calls[0]![0])).toContain("/api/auth/refresh");
    });

    it("lets the caller's own abort through", async () => {
        const socket = vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError"));
        const failure = await clientWith(socket)
            .createContainer({ type: "directory", parentId: "p" })
            .catch((error) => error);
        expect((failure as Error).name).toBe("AbortError");
    });
});

describe("an unchanged read", () => {
    it("is asked with the tag it was answered with, and drawn from what the tab holds", async () => {
        const socket = vi
            .fn()
            .mockResolvedValueOnce(ok({ id: "a", title: "first" }, 'W/"one"'))
            .mockResolvedValueOnce({ status: 304, body: undefined, etag: 'W/"one"' });
        const api = clientWith(socket);

        const first = await api.getContainer("a");
        (first as { title: string }).title = "changed by a caller";
        const again = await api.getContainer("a");

        expect(socket.mock.calls[1]![1]).toMatchObject({ ifNoneMatch: 'W/"one"' });
        // What the server sent, not what the first caller did to its copy of it.
        expect(again).toEqual({ id: "a", title: "first" });
    });

    it("is not offered a tag for a different question", async () => {
        const socket = vi.fn().mockResolvedValue(ok({ items: [], nextCursor: null }, 'W/"one"'));
        const api = clientWith(socket);

        await api.listChildren("a", { limit: 200 });
        await api.listChildren("a", { limit: 50 });

        expect(socket.mock.calls[1]![1]).toMatchObject({ ifNoneMatch: undefined });
    });

    it("is forgotten when the session is", async () => {
        const socket = vi.fn().mockResolvedValue(ok({ id: "a" }, 'W/"one"'));
        const api = clientWith(socket);

        await api.getContainer("a");
        api.clearSession();
        api.setSession({ accessToken: "token", expiresIn: 3600 } as never);
        await api.getContainer("a");

        expect(socket.mock.calls[1]![1]).toMatchObject({ ifNoneMatch: undefined });
    });
});

describe("without a socket — a desktop window and its own origin", () => {
    it("asks the route the catalogue names, with the catalogue's URL", async () => {
        const api = clientWith();

        await api.listChildren("abc", { limit: 200, query: "x" });
        await api.deleteContainer("abc").catch(() => undefined);
        await api.callPlugin("dev.note.mail", { containerId: "abc", action: "send" });

        const asked = fetchMock.mock.calls.map((call) => [(call[1] as RequestInit).method, String(call[0])]);
        expect(asked).toEqual([
            ["GET", "/api/containers/abc/children?limit=200&query=x"],
            ["DELETE", "/api/containers/abc"],
            ["POST", "/api/plugins/dev.note.mail/rpc"]
        ]);
    });
});
