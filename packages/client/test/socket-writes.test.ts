import { ApiClient, ApiRequestError } from "@/lib/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The four writes the socket carries, from the client's side (ADR 0138).
 *
 * Three rules carry the weight here and none is about the happy path.
 *
 * **An operation is named, not sniffed.** Only the four go over the socket; everything else this
 * client does is untouched, and the test for that is a write that is not one of them.
 *
 * **A refusal is an answer.** A 4xx that arrives as a frame has to become the same `ApiRequestError`
 * the identical HTTP call produces, or every caller in the shell grows a second way of reading a
 * failure depending on which transport it happened to take.
 *
 * **A dispatched write is never retried on another transport.** The server may have committed it and
 * lost the answer, so falling back to `fetch` is how one create becomes two. That is the assertion
 * that would be silently passing if the rule were removed, so it is checked by insisting `fetch` was
 * never called, rather than by looking at the error.
 */

const fetchMock = vi.fn();

beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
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

/** An error shaped like `SocketUnavailable`, without importing the connection module. */
function unavailable(reason: string, retryable: boolean): Error {
    const error = new Error(reason);
    error.name = "SocketUnavailable";
    Object.defineProperty(error, "retryable", { value: retryable, enumerable: true });
    return error;
}

function clientWith(socket: ReturnType<typeof vi.fn>): ApiClient {
    const api = new ApiClient({ socket: socket as never });
    api.setSession({ accessToken: "token", expiresIn: 3600 } as never);
    return api;
}

describe("writes over the socket", () => {
    it("names the operation, and never asks the network", async () => {
        const socket = vi.fn().mockResolvedValue({ status: 201, body: { id: "made" } });
        const api = clientWith(socket);

        const made = await api.createContainer({ type: "directory", parentId: "parent" });

        expect(made).toEqual({ id: "made" });
        expect(socket).toHaveBeenCalledWith(
            "containerCreate",
            undefined,
            { type: "directory", parentId: "parent" },
            undefined
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("carries the container the operation is about", async () => {
        const socket = vi.fn().mockResolvedValue({ status: 200, body: { id: "abc" } });
        const api = clientWith(socket);

        await api.updateContainer("abc", { title: "renamed" });
        await api.moveContainer("abc", { parentId: "elsewhere" });
        await api.deleteContainer("abc");

        expect(socket.mock.calls.map((call) => [call[0], call[1]])).toEqual([
            ["containerUpdate", "abc"],
            ["containerMove", "abc"],
            ["containerDelete", "abc"]
        ]);
    });

    it("leaves reads alone", async () => {
        const socket = vi.fn();
        const api = clientWith(socket);

        await api.request("/api/containers/roots");

        expect(socket).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("leaves every write that is not one of the four alone", async () => {
        const socket = vi.fn();
        const api = clientWith(socket);

        /*
         * The point of the allowlist. These are ordinary writes and they stay on HTTP, where they
         * have always been — the earlier design put every write route in the instance on the socket
         * because its verb matched, which is a far wider door than anything asked for.
         */
        await api.request("/api/layout", { method: "PUT", body: {} });
        await api.request("/api/containers/abc/restore", { method: "POST" });
        await api.request("/api/auth/logout", { method: "POST", skipAuth: true });

        expect(socket).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("turns a refusal into the error the identical HTTP call produces", async () => {
        const socket = vi.fn().mockResolvedValue({
            status: 403,
            body: { error: { code: "forbidden", message: "Not yours" } }
        });
        const api = clientWith(socket);

        const failure = await api.createContainer({ type: "directory", parentId: "p" }).catch((error) => error);

        expect(failure).toBeInstanceOf(ApiRequestError);
        expect((failure as ApiRequestError).code).toBe("forbidden");
        expect((failure as ApiRequestError).status).toBe(403);
        expect((failure as ApiRequestError).message).toBe("Not yours");
        // A refusal is an answer: it is not a reason to try the same write again elsewhere.
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("answers a 204 with nothing, as the delete route does", async () => {
        const socket = vi.fn().mockResolvedValue({ status: 204, body: undefined });
        const api = clientWith(socket);

        await expect(api.deleteContainer("abc")).resolves.toBeUndefined();
    });

    it("falls back to the network when the frame was never dispatched", async () => {
        const socket = vi.fn().mockRejectedValue(unavailable("the socket is not open", true));
        const api = clientWith(socket);

        await expect(api.createContainer({ type: "directory", parentId: "p" })).resolves.toEqual({ from: "http" });
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("does not make the write twice when its fate is unknown", async () => {
        const socket = vi.fn().mockRejectedValue(unavailable("the socket was dropped", false));
        const api = clientWith(socket);

        const failure = await api.createContainer({ type: "directory", parentId: "p" }).catch((error) => error);

        /*
         * **The assertion is `fetch`, not the error.** The server may have made the row and lost the
         * answer on the way back, so a second attempt on another transport is a second container. The
         * caller is told in the same words `fetch` uses when it cannot reach anything.
         */
        expect(fetchMock).not.toHaveBeenCalled();
        expect(failure).toBeInstanceOf(ApiRequestError);
        expect((failure as ApiRequestError).code).toBe("network");
    });

    it("lets the caller's own abort through, rather than retrying what was cancelled", async () => {
        const socket = vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError"));
        const api = clientWith(socket);

        const failure = await api.createContainer({ type: "directory", parentId: "p" }).catch((error) => error);

        expect((failure as Error).name).toBe("AbortError");
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
