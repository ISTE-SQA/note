import { describe, expect, it } from "vitest";
import { hashPassword, needsRehash, verifyPassword } from "../src/auth/passwords.js";

describe("password hashing", () => {
    it("produces an argon2id PHC string and verifies it", async () => {
        const hash = await hashPassword("correct horse battery staple");
        expect(hash.startsWith("$argon2id$")).toBe(true);
        await expect(verifyPassword(hash, "correct horse battery staple")).resolves.toBe(true);
        await expect(verifyPassword(hash, "correct horse battery stapl")).resolves.toBe(false);
    });

    it("salts, so the same password hashes differently every time", async () => {
        const [a, b] = await Promise.all([hashPassword("same password"), hashPassword("same password")]);
        expect(a).not.toBe(b);
    });

    it("treats a corrupt hash as a failed login rather than an exception", async () => {
        await expect(verifyPassword("not-a-hash", "anything")).resolves.toBe(false);
    });

    it("flags hashes below the current parameters, and only those", async () => {
        expect(needsRehash(await hashPassword("x".repeat(16)))).toBe(false);
        expect(needsRehash("$argon2id$v=19$m=4096,t=1,p=1$c2FsdA$aGFzaA")).toBe(true);
        expect(needsRehash("$argon2i$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA")).toBe(true);
        expect(needsRehash("plaintext-from-some-legacy-import")).toBe(true);
    });
});
