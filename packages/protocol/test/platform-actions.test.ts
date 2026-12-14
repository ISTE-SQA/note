import { describe, expect, it } from "vitest";
import { capabilityDeclarationSchema, containerActionSchema, isPlatformAction } from "../src/plugins.js";

/**
 * Security review 2026-12-14, M1: `container.*` is the platform's namespace. A manifest that declared
 * an action or a capability there would put a platform-only call in a menu or in the assistant's reach.
 */
describe("the platform's own action names", () => {
    it("are the container.* namespace and nothing else", () => {
        for (const name of ["container.toText", "container.search", "container.mirror", "container.export"]) {
            expect(isPlatformAction(name)).toBe(true);
        }
        for (const name of ["send", "folder.refresh", "mediawiki.refresh", "containers.x", "containerX"]) {
            expect(isPlatformAction(name)).toBe(false);
        }
    });

    it("cannot be declared as a manifest action", () => {
        expect(containerActionSchema.safeParse({ id: "container.search", name: "Search" }).success).toBe(false);
        expect(containerActionSchema.safeParse({ id: "refresh", name: "Refresh" }).success).toBe(true);
    });

    it("cannot be declared as a capability", () => {
        expect(capabilityDeclarationSchema.safeParse({ name: "container.toText" }).success).toBe(false);
        expect(capabilityDeclarationSchema.safeParse({ name: "calendar.createEvent" }).success).toBe(true);
    });
});
