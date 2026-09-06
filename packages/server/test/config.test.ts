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

    /**
     * `NODE_ENV` defaults to `development`, and development is what takes `Secure` off both session
     * cookies and lets the signing key in the repository past the two checks above. A deployment that
     * forgets one environment variable would therefore have served its sessions in the clear with
     * nothing anywhere saying so. The origin is the fact that cannot be forgotten — it is already what
     * CORS and the refresh cookie's scope come from — so it decides.
     */
    it("refuses to run in development against an https origin", () => {
        expect(() => loadConfig({ ...base, PUBLIC_ORIGIN: "https://note.uni.test" } as NodeJS.ProcessEnv)).toThrow(
            /NODE_ENV=production/
        );
    });

    it("is content with an https origin once the environment says so", () => {
        const config = loadConfig({
            ...base,
            NODE_ENV: "production",
            AUTH_SECRET: "x".repeat(40),
            PUBLIC_ORIGIN: "https://note.uni.test"
        } as NodeJS.ProcessEnv);
        expect(config.PUBLIC_ORIGIN).toBe("https://note.uni.test");
    });

    it("keeps a plain-http development origin working", () => {
        // The case the default exists for; it must not have been broken by the rule above.
        const config = loadConfig({ ...base, PUBLIC_ORIGIN: "http://localhost:4242" } as NodeJS.ProcessEnv);
        expect(config.NODE_ENV).toBe("development");
    });

    it("defaults the shared rate-limit budget and the service-token lifetime", () => {
        const config = loadConfig({ ...base } as NodeJS.ProcessEnv);
        expect(config.API_RATE_LIMIT).toBe(600);
        // Zero means "never lapses", which is what every token issued before the setting existed is.
        expect(config.PLUGIN_SERVICE_TOKEN_TTL_DAYS).toBe(0);
        expect(config.RENDER_SERVICE_ALLOWED_IPS).toEqual([]);
    });

    it("parses the render allowlist as a list", () => {
        const config = loadConfig({
            ...base,
            RENDER_SERVICE_ALLOWED_IPS: "10.0.0.0/8, 192.168.4.7"
        } as NodeJS.ProcessEnv);
        expect(config.RENDER_SERVICE_ALLOWED_IPS).toEqual(["10.0.0.0/8", "192.168.4.7"]);
    });

    it("parses the trusted proxies as a list, and trusts nobody by default", () => {
        expect(loadConfig({ ...base } as NodeJS.ProcessEnv).TRUSTED_PROXIES).toEqual([]);
        const config = loadConfig({
            ...base,
            TRUSTED_PROXIES: "10.42.0.0/16, 127.0.0.1"
        } as NodeJS.ProcessEnv);
        expect(config.TRUSTED_PROXIES).toEqual(["10.42.0.0/16", "127.0.0.1"]);
    });
});
