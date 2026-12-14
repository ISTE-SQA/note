import { describe, expect, it } from "vitest";
import type { ServiceActor } from "../src/auth/principal.js";
import type { ContainerTypeDescriptor, ContainerTypeRegistry } from "../src/containers/registry.js";
import { assertMayWriteConfig, personConfigBytes } from "../src/containers/service/mirror-config.js";

/**
 * Security review 2026-12-14, H4 and M7(c). The integration half, through the routes, is in
 * `accounts.integration.test.ts`; this is which types the rule takes in.
 */

function type(name: string, pluginId: string, fields: Partial<ContainerTypeDescriptor> = {}): ContainerTypeDescriptor {
    return { type: name, label: name, pluginId, derived: false, secrets: [], ...fields } as ContainerTypeDescriptor;
}

const chatServer = type("chat-server", "chat", { secrets: ["token"] });
const chatRoom = type("chat-room", "chat", { derived: true });
const chatDraft = type("chat-draft", "chat");
const calendarMonth = type("calendar-period", "calendar", { derived: true });
const section = type("document.section", "note.core", { derived: true });

const types = {
    knownTypes: async () => [chatServer, chatRoom, chatDraft, calendarMonth, section]
} as unknown as ContainerTypeRegistry;

const service: ServiceActor = { service: { pluginId: "chat" } } as unknown as ServiceActor;

const check = (
    actor: string | ServiceActor,
    descriptor: ContainerTypeDescriptor,
    config: Record<string, unknown> | null | undefined,
    creating = false
) => assertMayWriteConfig(types, actor, "owner", descriptor, config, creating ? "create" : "update");

describe("who may write a mirror's config", () => {
    it("refuses a grantee on a derived type of a plugin that holds a credential", async () => {
        await expect(check("grantee", chatRoom, { channelId: "other" })).rejects.toThrow(/Only the owner/);
        await expect(check("grantee", chatRoom, null)).rejects.toThrow(/Only the owner/);
        await expect(check("grantee", chatRoom, undefined, true)).rejects.toThrow(/Only the owner/);
    });

    it("lets the owner and the service write it, and a grantee leave it alone", async () => {
        await expect(check("owner", chatRoom, { channelId: "x" })).resolves.toBeUndefined();
        await expect(check(service, chatRoom, { channelId: "x" }, true)).resolves.toBeUndefined();
        await expect(check("grantee", chatRoom, undefined)).resolves.toBeUndefined();
    });

    it("leaves alone a derived type nobody acts on with a credential, and a type that is not derived", async () => {
        // A grantee's browser files an event into a month it has to create (calendar `periods.ts`).
        await expect(check("grantee", calendarMonth, { year: 2026, month: 12 }, true)).resolves.toBeUndefined();
        await expect(check("grantee", section, { level: 2 })).resolves.toBeUndefined();
        await expect(check("grantee", chatDraft, { text: "hi" })).resolves.toBeUndefined();
    });

    it("bounds what a person writes, and not what a service does", async () => {
        const big = { blob: "x".repeat(personConfigBytes) };
        await expect(check("owner", chatDraft, big)).rejects.toThrow(/at most/);
        await expect(check(service, chatDraft, big)).resolves.toBeUndefined();
    });
});
