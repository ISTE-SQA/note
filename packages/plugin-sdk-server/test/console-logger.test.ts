import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleLogger } from "../src/console-logger.js";

function spies() {
    return {
        log: vi.spyOn(console, "log").mockImplementation(() => {}),
        warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
        error: vi.spyOn(console, "error").mockImplementation(() => {})
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("consoleLogger", () => {
    it("prefixes the message with the name and passes the first argument, or an empty string", () => {
        const { log, warn, error } = spies();
        const logger = consoleLogger("mail", "info");
        logger.info("polled", { accounts: 2 }, "dropped");
        logger.warn("slow");
        logger.error("failed", null);
        expect(log).toHaveBeenCalledWith("[mail] polled", { accounts: 2 });
        expect(warn).toHaveBeenCalledWith("[mail] slow", "");
        expect(error).toHaveBeenCalledWith("[mail] failed", "");
    });

    it("says debug lines only at debug, and nothing at all when silent", () => {
        const { log, warn, error } = spies();
        consoleLogger("chat", "info").debug("hidden");
        expect(log).not.toHaveBeenCalled();
        consoleLogger("chat", "debug").debug("shown");
        expect(log).toHaveBeenCalledWith("[chat] shown", "");
        log.mockClear();
        const silent = consoleLogger("chat", "silent");
        silent.debug("a");
        silent.info("b");
        silent.warn("c");
        silent.error("d");
        expect([log, warn, error].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
    });
});
