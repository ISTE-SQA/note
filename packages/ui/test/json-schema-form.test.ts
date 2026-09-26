import { describe, expect, it } from "vitest";
import { parseSettingsSchema, toDraft, toSettings, visibleFields } from "../src/components/schema-form/schema";

/**
 * The `children` field kind (`x-note-children`, ADR 0155): a checklist of the configured container's
 * children, stored as the values that are **unticked**.
 */
describe("a children checklist field", () => {
    const schema = {
        type: "object",
        properties: {
            hiddenFolders: {
                type: "array",
                items: { type: "string" },
                title: "Folders",
                default: [],
                "x-note-children": { type: "mail-folder", value: "path" }
            }
        }
    };

    it("is recognised, with the child type and the key it stores", () => {
        expect(parseSettingsSchema(schema).fields[0]).toMatchObject({
            kind: "children",
            containerType: "mail-folder",
            valueKey: "path"
        });
    });

    it("round-trips the unticked values as an array", () => {
        const form = parseSettingsSchema(schema);
        const draft = toDraft(form, { hiddenFolders: ["Junk", "Archive/2019"] });
        expect(toSettings(form, draft, {}).values).toEqual({ hiddenFolders: ["Junk", "Archive/2019"] });
    });

    it("stores an empty list, not an absent key, when nothing is unticked", () => {
        const form = parseSettingsSchema(schema);
        expect(toSettings(form, toDraft(form, {}), { hiddenFolders: ["Junk"] }).values).toEqual({
            hiddenFolders: []
        });
    });

    it("refuses an annotation on something that is not a list of strings", () => {
        const form = parseSettingsSchema({
            type: "object",
            properties: { folder: { type: "string", "x-note-children": { type: "mail-folder", value: "path" } } }
        });
        expect(form.fields[0]).toMatchObject({ kind: "unsupported" });
    });
});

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
 * A form that asks *how* to sign in and then asks for what that method needs (ADR 0010).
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

/**
 * `x-note-unlimited`: a count whose empty box means "all of them" (the wiki's page and category
 * windows). The whole point is that **All and a stored number are two different things**, so the
 * cases below are all about telling `null`, absent and a number apart.
 */
describe("a count that can say All", () => {
    const schema = {
        type: "object",
        required: ["pages"],
        properties: {
            pages: {
                type: "integer",
                title: "Pages to mirror",
                default: 200,
                minimum: 1,
                maximum: 5000,
                "x-note-unlimited": true
            },
            // The neighbour that did not opt in, so every assertion below has a control.
            namespace: { type: "integer", default: 0, minimum: 0 }
        }
    };
    const form = parseSettingsSchema(schema);
    const pages = form.fields.find((field) => field.name === "pages")!;

    it("carries the bounds the box clamps to, which nothing read before", () => {
        expect(pages).toMatchObject({ kind: "integer", min: 1, max: 5000, step: 1, unlimited: true });
    });

    it("does not offer All to a field that did not ask for it", () => {
        expect(form.fields.find((field) => field.name === "namespace")).not.toHaveProperty("unlimited");
    });

    it("stores an emptied box as null — an answer, not an absent key", () => {
        const result = toSettings(form, { pages: "", namespace: "0" }, { pages: 200, namespace: 0 });
        expect(result.errors).toEqual({});
        expect(result.values).toEqual({ pages: null, namespace: 0 });
    });

    it("does not call an emptied one missing, whatever `required` says", () => {
        expect(toSettings(form, { pages: "", namespace: "0" }, {}).errors).toEqual({});
    });

    /**
     * The bug this guards: `settings[name] ?? default` reads a stored `null` as "nothing stored" and
     * puts 200 back, so All silently became 200 the next time the dialog was opened.
     */
    it("re-opens a saved All as an empty box, not as the default", () => {
        expect(toDraft(form, { pages: null, namespace: 0 })).toEqual({ pages: "", namespace: "0" });
    });

    it("still fills an absent value from the default, which is not All", () => {
        expect(toDraft(form, {})).toEqual({ pages: "200", namespace: "0" });
    });

    it("round-trips a number typed back over All", () => {
        const result = toSettings(form, { pages: "50", namespace: "0" }, { pages: null });
        expect(result.values).toEqual({ pages: 50, namespace: 0 });
    });

    it("keeps emptying an ordinary optional field a removal", () => {
        const optional = parseSettingsSchema({ type: "object", properties: { limit: { type: "integer" } } });
        expect(toSettings(optional, { limit: "" }, { limit: 5 }).values).toEqual({});
    });
});
