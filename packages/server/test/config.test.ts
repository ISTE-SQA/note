import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const base = {
    DATABASE_URL: "postgres://note:note@127.0.0.1:5432/note",
    AUTH_SECRET: "dev-insecure-change-me"
};

describe("loadConfig", () => {
    it("applies defaults for everything optional", () => {
        const config = loadConfig({ ...base } as NodeJS.ProcessEnv);
        expect(config.NODE_ENV).toBe("development");
        expect(config.PORT).toBe(8080);
        expect(config.ACCESS_TOKEN_TTL).toBe(900);
    });

    it("rejects a missing database url", () => {
        expect(() => loadConfig({ AUTH_SECRET: "x".repeat(40) } as NodeJS.ProcessEnv)).toThrow(/DATABASE_URL/);
    });

    it("coerces numeric and boolean environment strings", () => {
        const config = loadConfig({ ...base, PORT: "1234", S3_FORCE_PATH_STYLE: "false" } as NodeJS.ProcessEnv);
        expect(config.PORT).toBe(1234);
        expect(config.S3_FORCE_PATH_STYLE).toBe(false);
    });

    it("refuses the development auth secret outside development", () => {
        expect(() => loadConfig({ ...base, NODE_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(/AUTH_SECRET/);
    });

    it("refuses a short auth secret outside development", () => {
        expect(() =>
            loadConfig({ ...base, NODE_ENV: "production", AUTH_SECRET: "too-short" } as NodeJS.ProcessEnv)
        ).toThrow(/at least 32 characters/);
    });
});
