import { describe, expect, it } from "vitest";
import { parseSettingsSchema, toDraft, toSettings } from "../src/lib/json-schema-form";

/**
 * The `container` field kind (`x-note-container`): a setting whose value is another container's id.
 * Without it a schema like the mail account's `calendarId` renders as a box asking for a uuid.
 */
describe("a container reference field", () => {
    const schema = {
        type: "object",
        properties: {
            calendarId: { type: "string", title: "File invitations in", "x-note-container": { type: "calendar" } }
        }
    };

    it("is recognised, and carries the type the picker filters by", () => {
        const form = parseSettingsSchema(schema);
        expect(form.fields).toHaveLength(1);
        expect(form.fields[0]).toMatchObject({
            name: "calendarId",
            label: "File invitations in",
            kind: "container",
            containerType: "calendar"
        });
    });

    it("round-trips an id as a plain string", () => {
        const form = parseSettingsSchema(schema);
        const id = "0192f8a1-2b3c-7def-8123-456789abcdef";
        const draft = toDraft(form, { calendarId: id });
        expect(draft.calendarId).toBe(id);
        expect(toSettings(form, draft, {}).values).toEqual({ calendarId: id });
    });

    it("treats an emptied one as unset rather than as an empty id", () => {
        const form = parseSettingsSchema(schema);
        const result = toSettings(form, { calendarId: "" }, { calendarId: "old" });
        expect(result.errors).toEqual({});
        expect(result.values).toEqual({});
    });

    it("refuses the annotation on anything that is not a string", () => {
        const form = parseSettingsSchema({
            type: "object",
            properties: { count: { type: "integer", "x-note-container": { type: "calendar" } } }
        });
        expect(form.fields[0]).toMatchObject({ kind: "unsupported" });
    });

    it("refuses it without a type, which would offer the whole tree", () => {
        const form = parseSettingsSchema({
            type: "object",
            properties: { anything: { type: "string", "x-note-container": {} } }
        });
        expect(form.fields[0]).toMatchObject({ kind: "unsupported" });
    });
});
