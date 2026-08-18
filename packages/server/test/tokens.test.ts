import { describe, expect, it, vi } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { AppError } from "../src/http/errors.js";
import {
    constantTimeEquals,
    generateOpaqueToken,
    hashOpaqueToken,
    signAccessToken,
    verifyAccessToken
} from "../src/auth/tokens.js";

const config: Config = loadConfig({
    DATABASE_URL: "postgres://note:note@127.0.0.1:5432/note",
    AUTH_SECRET: "dev-insecure-change-me"
} as NodeJS.ProcessEnv);

const claims = { userId: "019ff000-0000-7000-8000-000000000001", role: "member" as const, familyId: "fam-1" };

describe("access tokens", () => {
    it("round-trips its claims", async () => {
        const token = await signAccessToken(config, claims);
        // `expiresAt` is not a claim that goes in — it is `exp`, read back out, because the WebSocket
        // gateway holds a credential open and needs its own clock to enforce.
        await expect(verifyAccessToken(config, token)).resolves.toEqual({
            ...claims,
            expiresAt: expect.any(Number)
        });
    });

    it("rejects a token signed with a different secret", async () => {
        const token = await signAccessToken({ ...config, AUTH_SECRET: "a-completely-different-secret" }, claims);
        await expect(verifyAccessToken(config, token)).rejects.toBeInstanceOf(AppError);
    });

    it("rejects a tampered payload", async () => {
        const token = await signAccessToken(config, claims);
        const [header, , signature] = token.split(".");
        const forged = Buffer.from(JSON.stringify({ sub: "someone-else", role: "admin", fam: "x" })).toString(
            "base64url"
        );
        await expect(verifyAccessToken(config, `${header}.${forged}.${signature}`)).rejects.toBeInstanceOf(AppError);
    });

    it("rejects an expired token", async () => {
        const token = await signAccessToken({ ...config, ACCESS_TOKEN_TTL: 60 }, claims);
        // The token is valid right now; only the passage of time may invalidate it.
        await expect(verifyAccessToken(config, token)).resolves.toEqual({
            ...claims,
            expiresAt: expect.any(Number)
        });

        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date(Date.now() + 120_000));
            await expect(verifyAccessToken(config, token)).rejects.toBeInstanceOf(AppError);
        } finally {
            vi.useRealTimers();
        }
    });

    it("rejects a token whose role is not a real role", async () => {
        const token = await signAccessToken(config, { ...claims, role: "superuser" as never });
        await expect(verifyAccessToken(config, token)).rejects.toThrow(/Malformed/);
    });
});

describe("opaque tokens", () => {
    it("generates unpredictable, unique values", () => {
        const tokens = new Set(Array.from({ length: 200 }, () => generateOpaqueToken()));
        expect(tokens.size).toBe(200);
        expect([...tokens][0]!.length).toBeGreaterThanOrEqual(40);
    });

    it("hashes deterministically and irreversibly", () => {
        const token = generateOpaqueToken();
        expect(hashOpaqueToken(token)).toBe(hashOpaqueToken(token));
        expect(hashOpaqueToken(token)).not.toContain(token);
        expect(hashOpaqueToken(token)).toHaveLength(64);
    });

    it("compares in constant time without throwing on length mismatch", () => {
        expect(constantTimeEquals("abc", "abc")).toBe(true);
        expect(constantTimeEquals("abc", "abd")).toBe(false);
        expect(constantTimeEquals("abc", "abcd")).toBe(false);
    });
});
