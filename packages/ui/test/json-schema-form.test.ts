import { describe, expect, it } from "vitest";
import { parseSettingsSchema, toDraft, toSettings, visibleFields } from "../src/components/schema-form/schema";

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

/**
 * A form that asks *how* to sign in and then asks for what that method needs (ADR 0033).
 *
 * The two annotations exist for this one shape. Without them an account dialog shows every
 * credential every method could want, all at once, and can mark none of them required honestly.
 */
describe("a form whose fields depend on a choice", () => {
    const schema = {
        type: "object",
        required: ["auth", "username", "password", "token"],
        properties: {
            auth: {
                type: "string",
                title: "Sign-in",
                enum: ["none", "botPassword", "oauth2"],
                default: "none",
                "x-note-enum-labels": { none: "None", botPassword: "Bot password", oauth2: "Access token" }
            },
            username: { type: "string", "x-note-visible-when": { field: "auth", equals: ["botPassword"] } },
            password: { type: "string", "x-note-visible-when": { field: "auth", equals: ["botPassword"] } },
            token: { type: "string", "x-note-visible-when": { field: "auth", equals: ["oauth2"] } }
        }
    };
    const form = parseSettingsSchema(schema);
    const names = (draft: Record<string, string | boolean>): string[] =>
        visibleFields(form, draft).map((field) => field.name);

    it("offers the enum's values under the labels a person can read", () => {
        expect(form.fields[0]).toMatchObject({
            kind: "enum",
            options: [
                { key: "none", label: "None", value: "none" },
                { key: "botPassword", label: "Bot password", value: "botPassword" },
                { key: "oauth2", label: "Access token", value: "oauth2" }
            ]
        });
    });

    it("shows only the credentials the chosen method uses", () => {
        expect(names({ auth: "none" })).toEqual(["auth"]);
        expect(names({ auth: "botPassword" })).toEqual(["auth", "username", "password"]);
        expect(names({ auth: "oauth2" })).toEqual(["auth", "token"]);
    });

    it("does not call a hidden field required, however the schema lists it", () => {
        const result = toSettings(form, { auth: "none", username: "", password: "", token: "" }, {});
        expect(result.errors).toEqual({});
        expect(result.values).toEqual({ auth: "none" });
    });

    it("still requires the ones it is showing", () => {
        const result = toSettings(form, { auth: "botPassword", username: "", password: "", token: "" }, {});
        expect(Object.keys(result.errors)).toEqual(["username", "password"]);
    });

    /**
     * Switching methods must not throw away the other one's answers: somebody trying a token, finding
     * their wiki has no OAuth extension, and switching back should find their username where it was.
     */
    it("leaves the hidden method's stored answers exactly as they were", () => {
        const stored = { auth: "botPassword", username: "Ada@note", token: "kept" };
        const result = toSettings(form, { auth: "oauth2", username: "", password: "", token: "abc" }, stored);
        expect(result.values).toEqual({ auth: "oauth2", username: "Ada@note", token: "abc" });
    });

    it("shows a field whose rule points at a setting that does not exist", () => {
        const orphan = parseSettingsSchema({
            type: "object",
            properties: { token: { type: "string", "x-note-visible-when": { field: "missing", equals: ["yes"] } } }
        });
        expect(visibleFields(orphan, toDraft(orphan, {})).map((field) => field.name)).toEqual(["token"]);
    });
});
