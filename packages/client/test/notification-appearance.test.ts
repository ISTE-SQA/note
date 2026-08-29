import type { Notification } from "@note/protocol";
import { Bell, CircleAlert, File as FileIcon, Workflow } from "@lucide/vue";
import { describe, expect, it, vi } from "vitest";

/**
 * What a notification row is drawn with (ADR 0099).
 *
 * Three questions, and each of them was a decision rather than a default: what a notification with no
 * icon gets, what one with an icon nobody has heard of gets, and whether "the emitter asked for
 * `file`" can be told apart from "the emitter asked for nonsense" — which it could not while the
 * fallback and the `file` glyph were the same component compared by identity.
 *
 * **The real icon set, not a stub.** Every other suite here mocks `@lucide/vue` for the speed, and
 * cannot ask the question this one is about: a mocked module namespace *throws* on a name it does not
 * carry, where the real one answers `undefined` — so a stub would turn "lucide has never heard of
 * this" into a crash and hide the fallback entirely.
 */

vi.mock("@/state/auth", () => ({ userSettings: { value: {} } }));
vi.mock("@/state/container-types", () => ({ describeType: () => undefined }));
vi.mock("@/lib/logger", () => ({ logger: { warn: () => {}, error: () => {}, info: () => {} } }));

const { iconsReady } = await import("@/components/sidebar/icons");
const { defaultIconName, notificationIcon, notificationTint } = await import("@/components/notifications/appearance");

function note(overrides: Partial<Notification> = {}): Notification {
    return {
        id: "01912f00-0000-7000-8000-0000000000a1",
        source: "shell",
        kind: "workflow.notify",
        containerId: null,
        title: "Something happened",
        body: null,
        icon: null,
        color: null,
        actions: [],
        count: 1,
        readAt: null,
        createdAt: "2026-08-29T10:00:00.000Z",
        updatedAt: "2026-08-29T10:00:00.000Z",
        ...overrides
    };
}

describe("what a notification is drawn with", () => {
    it("defaults by kind, not by source", () => {
        // Every notification in the product is attributed to `shell` — the runner emits through a user
        // actor — so `source` cannot tell a workflow from a system notice and `kind` can.
        expect(defaultIconName({ kind: "workflow.notify" })).toBe("workflow");
        expect(defaultIconName({ kind: "workflow.something.else" })).toBe("workflow");
        expect(defaultIconName({ kind: "system.notice" })).toBe("bell");
        expect(defaultIconName({ kind: "mail.received" })).toBe("bell");
    });

    it("draws what the emitter asked for once the icon set is here", async () => {
        await iconsReady();
        expect(notificationIcon(note({ icon: "circle-alert" }))).toBe(CircleAlert);
        expect(notificationIcon(note({ icon: null }))).toBe(Workflow);
        expect(notificationIcon(note({ kind: "system.notice" }))).toBe(Bell);
    });

    it("falls back to the kind's glyph for a name lucide has never heard of", async () => {
        await iconsReady();
        // Not to `file`, which is what `resolveIcon` alone would have answered: a row wearing the
        // sidebar's document glyph says something wrong rather than nothing.
        expect(notificationIcon(note({ icon: "definitely-not-an-icon" }))).toBe(Workflow);
    });

    it("keeps a deliberate `file` rather than reading it as a miss", async () => {
        await iconsReady();
        // The reason `knownIcon` exists. `resolveIcon("file")` and `resolveIcon("nonsense")` are the
        // same component, so a fallback decided by comparing against it would send this to `workflow`.
        expect(notificationIcon(note({ icon: "file" }))).toBe(FileIcon);
    });

    it("tints by token name, so the colour follows the theme", () => {
        expect(notificationTint(note({ color: "red" }))).toEqual({ color: "var(--note-label-red)" });
        // No colour is not a colour: the glyph stays in the row's own foreground, which is what makes
        // an uncoloured notification look like the rest of the shell rather than like slate.
        expect(notificationTint(note({ color: null }))).toBeUndefined();
    });
});
