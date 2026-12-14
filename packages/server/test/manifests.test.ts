import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { containerTypeManifestSchema, pluginManifestSchema, resolveRisk, type Risk } from "@note/protocol";
import { platformTriggers } from "../src/workflows/triggers.js";
import { manifest as calendar } from "../../plugins/calendar/manifest.js";
import { manifest as chat } from "../../plugins/chat/manifest.js";
import { manifest as directory } from "../../plugins/directory/manifest.js";
import { manifest as document } from "../../plugins/document/manifest.js";
import { manifest as excalidraw } from "../../plugins/excalidraw/manifest.js";
import { manifest as file } from "../../plugins/file/manifest.js";
import { manifest as hylimo } from "../../plugins/hylimo/manifest.js";
import { manifest as literature } from "../../plugins/literature/manifest.js";
import { manifest as mail } from "../../plugins/mail/manifest.js";
import { manifest as mediawiki } from "../../plugins/mediawiki/manifest.js";
import { manifest as probe } from "../../plugins/probe/manifest.js";
import { manifest as rocketchat } from "../../plugins/rocketchat/manifest.js";
import { manifest as table } from "../../plugins/table/manifest.js";
import { manifest as workflow } from "../../plugins/workflow/manifest.js";

/**
 * Every operation the first-party plugins publish, and the class each one resolves to (ADR 0035).
 *
 * It lives under `server` rather than beside any one plugin because it is about all of them at once,
 * and because the server is what reads a manifest in anger — the registry, the RPC route, and
 * eventually the operation registry the agent binds to.
 *
 * What it is really guarding is the sentence in ADR 0035 that says the classification is only as good
 * as the manifests: an operation that nobody classified falls back to `confirm`, which is safe but is
 * *not* what any of these mean. Adding a capability or an action without saying what it is should
 * therefore fail here, in a diff, rather than surface later as a dialog nobody expected — or, worse,
 * as a `send` that resolved to something permissive because the fallback changed one day.
 */

const manifests = {
    calendar,
    chat,
    directory,
    document,
    excalidraw,
    file,
    hylimo,
    literature,
    mail,
    mediawiki,
    probe,
    rocketchat,
    table,
    workflow
};

interface Operation {
    plugin: string;
    containerType: string;
    kind: "capability" | "action";
    name: string;
    risk: Risk;
    declared: boolean;
}

function operations(): Operation[] {
    const found: Operation[] = [];
    for (const [plugin, manifest] of Object.entries(manifests)) {
        for (const raw of manifest.containerTypes ?? []) {
            // Parsed rather than read raw, so defaults are applied exactly as the platform applies
            // them: a test that reads the literal would pass on a manifest the server rejects.
            const type = containerTypeManifestSchema.parse(raw);
            for (const capability of type.capabilities) {
                found.push({
                    plugin,
                    containerType: type.type,
                    kind: "capability",
                    name: capability.name,
                    risk: resolveRisk(capability),
                    declared: capability.risk !== undefined || capability.humanOnly === true
                });
            }
            for (const action of type.actions) {
                found.push({
                    plugin,
                    containerType: type.type,
                    kind: "action",
                    name: `${type.type}.${action.id}`,
                    risk: resolveRisk({ name: action.id, risk: action.risk }),
                    declared: action.risk !== undefined
                });
            }
        }
    }
    return found;
}

describe("the first-party manifests", () => {
    it("classify every operation they publish", () => {
        const undeclared = operations()
            .filter((operation) => !operation.declared)
            .map((operation) => `${operation.plugin}: ${operation.kind} ${operation.name}`);
        expect(undeclared).toEqual([]);
    });

    /**
     * A platform preference a plugin's code reads or writes is one its manifest names.
     *
     * The shell refuses an undeclared key, and until 2026-09-15 it did so quietly: the chat plugin
     * shipped reading and writing `defaultChatFolderId` and `defaultAgentMode` with neither declared,
     * so both menus showed the default for ever and a chosen folder never reached the server. Nothing
     * but a browser could see that, so the source is read here instead.
     */
    it("declare every platform preference their code uses", () => {
        const missing: string[] = [];
        for (const [name, manifest] of Object.entries(manifests)) {
            const declared = new Set(pluginManifestSchema.parse(manifest).platform?.preferences ?? []);
            const used = new Set<string>();
            for (const file of sources(fileURLToPath(new URL(`../../plugins/${name}/src`, import.meta.url)))) {
                const text = readFileSync(file, "utf8");
                for (const match of text.matchAll(/preferences\.set\(\s*\{([^}]*)\}/g)) {
                    for (const key of match[1]!.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*[:,]/g)) {
                        used.add(key[1]!);
                    }
                }
                for (const match of text.matchAll(/preferences\.value\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
                    used.add(match[1]!);
                }
            }
            missing.push(...[...used].filter((key) => !declared.has(key)).map((key) => `${name}: ${key}`));
        }
        expect(missing).toEqual([]);
    });

    it("publish nothing that reaches the outside world in a class below `never`", () => {
        // The pull/push line of ADR 0035, checked from the other end: these are the operations known
        // to put something into a system outside this one, named here rather than inferred, so that
        // a manifest quietly relaxing one of them is a failure and not a silent policy change.
        const push = [
            "mail:mail-draft.send",
            "mail:mail-message.read",
            "mail:mail-message.loadImages",
            "mail:mail-message.trash",
            "mail:mail-message.junk",
            "mail:mail-message.notJunk",
            "mail:mail-folder.emptyFolder",
            "mail:mail-draft.saveDraft",
            "mail:contacts.sendInvitation",
            "rocketchat:contacts.sendInvitation",
            "rocketchat:rocketchat-draft.send",
            "rocketchat:rocketchat-channel.send",
            "rocketchat:rocketchat-channel.read",
            "rocketchat:rocketchat-channel.react",
            "rocketchat:rocketchat-channel.edit",
            "rocketchat:rocketchat.startDirectMessage"
        ];
        // Keyed by plugin *and* name: `contacts.search` and `contacts.sendInvitation` are declared by
        // mail and by RocketChat both (ADR 0029 — the capability is the question, the plugin is the
        // channel), so a map on the name alone would let one of the two relax without being noticed.
        const byName = new Map(operations().map((operation) => [`${operation.plugin}:${operation.name}`, operation]));
        for (const name of push) {
            // Absent is the strongest answer there is: most of these are RPC actions their service
            // implements with no manifest entry at all, so nothing — a menu, a capability call, the
            // agent — has a name to reach them by. Present means somebody gave one a menu item, and
            // then it has to say `never` out loud. Both collapse to the same assertion, which is why
            // this is one line rather than a skip pretending to be a check.
            expect(byName.get(name)?.risk ?? "never", `${name} must be unreachable`).toBe("never");
        }
    });

    it("publish none of RocketChat's app gestures below `never`, under any of its types", () => {
        // RPC actions that put something on the RocketChat server: a press in an app's message, a
        // command run, a press in a form and its submit, a discussion or channel made (ADR 0230, 0231,
        // security review 2026-12-14 M15). Their services implement them with no manifest entry, so
        // nothing names them; a manifest entry under any type, as an action or as a capability whose
        // verb is one of these, is a door to one and must say `never`.
        const gestures = new Set([
            "interact",
            "runCommand",
            "formAction",
            "submitForm",
            "createDiscussion",
            "createChannel"
        ]);
        const reached = operations().filter(
            (operation) => operation.plugin === "rocketchat" && gestures.has(operation.name.split(".").at(-1)!)
        );
        for (const operation of reached) {
            expect(operation.risk, `${operation.plugin}:${operation.name} must be unreachable`).toBe("never");
        }
    });

    it("ask in a chat, and only there, for the two that step on a RocketChat server for a drafted form", () => {
        // The one documented exception to the push line (ADR 0231): drafting a form with `presses`, and
        // `formSteps`, run an app's command and press its controls on the server — asked for in the chat,
        // one approval with the steps shown, never the submit. So `confirm`, and never lower: `write`
        // would run them unasked in auto mode. A workflow's operate node refuses a plugin's `confirm`
        // (`refusal` in workflows/runner/nodes.ts) and its agent node refuses every `confirm`
        // (workflows/scope.ts), so nothing runs them with nobody asked.
        const byName = new Map(operations().map((operation) => [`${operation.plugin}:${operation.name}`, operation]));
        for (const name of ["rocketchat:rocketchat.draftForm", "rocketchat:rocketchat.formSteps"]) {
            expect(["confirm", "never"], `${name} must ask, or be unreachable`).toContain(
                byName.get(name)?.risk ?? "never"
            );
        }
    });

    /** The inventory, so that `docs/agent/operations.md` can be checked against something. */
    it("resolve to the classes the operations reference documents", () => {
        const table = Object.fromEntries(
            operations().map((operation) => [`${operation.plugin}:${operation.name}`, operation.risk])
        );
        expect(table).toMatchInlineSnapshot(`
          {
            "calendar:calendar.applyResponse": "write",
            "calendar:calendar.createEvent": "write",
            "calendar:calendar.readInvitation": "read",
            "file:file.create": "write",
            "hylimo:hylimo.setSource": "write",
            "literature:literature.fetchPdf": "confirm",
            "literature:literature.fromBibtex": "write",
            "mail:contacts.search": "read",
            "mail:contacts.sendInvitation": "never",
            "mail:mail-account.importHistory": "confirm",
            "mail:mail-account.stopImport": "write",
            "mediawiki:mediawiki-page.page": "write",
            "mediawiki:mediawiki-page.refresh": "write",
            "mediawiki:mediawiki-site.fetchAllPages": "confirm",
            "mediawiki:mediawiki-site.fetchEverything": "confirm",
            "mediawiki:mediawiki-site.refresh": "write",
            "mediawiki:mediawiki-site.stopFetching": "write",
            "rocketchat:contacts.search": "read",
            "rocketchat:contacts.sendInvitation": "never",
            "rocketchat:rocketchat-channel.fetchAll": "confirm",
            "rocketchat:rocketchat-channel.refresh": "write",
            "rocketchat:rocketchat-channel.stopFetching": "write",
            "rocketchat:rocketchat.checkForm": "read",
            "rocketchat:rocketchat.commands": "read",
            "rocketchat:rocketchat.draftForm": "confirm",
            "rocketchat:rocketchat.formSteps": "confirm",
            "rocketchat:rocketchat.startDirectMessage": "never",
            "table:table.fromCells": "write",
            "table:table.setCells": "write",
          }
        `);
    });
});

/**
 * What may be queued when there is no server (ADR 0042).
 *
 * The rule is narrow and is worth guarding lexically, because the failure it prevents is silent: an
 * action queued today and run in an hour that *reads* something answers with what was true an hour
 * ago, and the caller has long since stopped looking. A verb is the only thing available to check
 * from here, and a read-shaped verb is never something to do late.
 */
describe("deferrable actions", () => {
    const readShaped = /^(read|refresh|fetch|list|get|load|search|check|poll)/i;

    for (const [name, manifest] of Object.entries(manifests)) {
        const deferrable = manifest.backend?.deferrable ?? [];
        if (deferrable.length === 0) {
            continue;
        }

        it(`${name} only defers things worth doing late`, () => {
            for (const action of deferrable) {
                expect(action, `${name}: ${action} reads, so it cannot be queued`).not.toMatch(readShaped);
            }
        });
    }

    /**
     * The ones that are, and the reason the list is short. Written as an expectation rather than left
     * implicit so that adding one is a decision somebody makes in a diff — every entry is something
     * this product puts on somebody else's server.
     *
     * `react` and `edit` were added on 2026-08-31 after the twenty `core.rpc` actions were inventoried
     * against the rule: an action may wait when doing it an hour later is the same act and nobody is
     * reading its result. Those two pass; the three that create a room do not, because each returns an
     * id the caller immediately navigates to, and they would need caller-chosen ids first (ADR 0045
     * set that precedent for containers). Everything else is a read.
     */
    it("is exactly the sends, across every first-party plugin", () => {
        const all = Object.entries(manifests).flatMap(([name, manifest]) =>
            (manifest.backend?.deferrable ?? []).map((action) => `${name}.${action}`)
        );
        expect(all.sort()).toEqual([
            "mail.send",
            "mail.sendInvitation",
            "rocketchat.edit",
            "rocketchat.react",
            "rocketchat.send"
        ]);
    });
});

/**
 * The types whose text is a **summary of what is inside them** — indexed by title only.
 *
 * `toText` answers two questions that want opposite things. The agent asking "what is in this room"
 * wants the transcript; the index wants nothing of the sort, because every word of that transcript is
 * already indexed under the message that said it. Indexed both ways, a word spoken once came back as
 * two hits — the message, and the room, whose snippet was a piece of transcript that did not contain
 * the search term at all. The second row cost a click and pointed at nothing.
 *
 * `textSummarisesChildren` is a type saying which of the two it is, and the indexer then treats it the
 * way it already treats a plain listing: keep the title, drop the body. Pinned here rather than left
 * implicit, because it is a judgement about each type's `toText` that nothing in the code can check —
 * exactly like the `deferrable` list above.
 */
describe("text that summarises a subtree", () => {
    /**
     * Parsed, not read raw. A manifest is authored as a plain object and the defaults live in the
     * schema, so an undeclared boolean is `undefined` here and `false` everywhere the server looks at
     * it — the same reason `manifestOf` parses rather than casts.
     */
    const typesOf = (manifest: (typeof manifests)[keyof typeof manifests]) =>
        manifest.containerTypes.map((type) => containerTypeManifestSchema.parse(type));

    const declared = Object.entries(manifests).flatMap(([name, manifest]) =>
        typesOf(manifest)
            .filter((type) => type.textSummarisesChildren)
            .map((type) => `${name}.${type.type}`)
    );

    it("is exactly the containers that hold other people's words", () => {
        expect(declared.sort()).toEqual([
            // The bibliography: every source on the shelf, each its own container.
            "literature.literature-library",
            // The folder list, the subject lines, and then every message in the conversation.
            "mail.mail-account",
            "mail.mail-folder",
            "mail.mail-thread",
            // The room list, the rooms in a section, and a channel's whole transcript.
            "rocketchat.rocketchat-channel",
            "rocketchat.rocketchat-group",
            "rocketchat.rocketchat-server"
        ]);
    });

    it("is never declared by a structural type, which already gets the rule", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            for (const type of typesOf(manifest)) {
                if (type.structural) {
                    expect(
                        type.textSummarisesChildren,
                        `${name}.${type.type}: a structural type's text is already a listing, which is not indexed`
                    ).toBe(false);
                }
            }
        }
    });

    /**
     * The trap this exists for. A plugin with no backend service never answers the projection door,
     * so the server never sees its `toText` at all: the body falls back to a listing, which is not
     * indexed either way, and the flag does exactly nothing. A fixture was given the flag on that
     * mistaken basis and its test passed with the rule switched off — which is the failure mode of a
     * declaration that cannot bite.
     */
    it("is only declared where a service can actually answer with that text", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            const summarising = typesOf(manifest).filter((type) => type.textSummarisesChildren);
            if (summarising.length === 0) {
                continue;
            }
            expect(
                manifest.backend,
                `${name} declares textSummarisesChildren but has no service to project text from, so it does nothing`
            ).toBeTruthy();
        }
    });
});

/**
 * **Exports made without a browser** (ADR 0006).
 *
 * The same trap as a summarising text: a `{ from: "service" }` export on a plugin with no service is a
 * call that can never succeed, so every such export would take the slow way round through the render
 * service and nothing would say why. And the inventory is written down, because each entry is a claim
 * that a page's `toExportBytes` has a server-side twin that writes the same file.
 */
describe("exports made without a browser", () => {
    const declared = Object.entries(manifests).flatMap(([name, manifest]) =>
        manifest.containerTypes.flatMap((raw) => {
            const type = containerTypeManifestSchema.parse(raw);
            return type.exports.map((entry) => ({ name, manifest, type: type.type, entry }));
        })
    );

    it("are exactly the stored file, an event's iCalendar and a source's BibTeX", () => {
        const described = declared.map(({ name, type, entry }) =>
            entry.from === "blob" ? `${name}.${type}: blob ${entry.configKey}` : `${name}.${type}: ${entry.mimeType}`
        );
        expect(described.sort()).toEqual([
            "calendar.calendar-event: text/calendar",
            "file.file: blob blobId",
            "literature.literature: application/x-bibtex"
        ]);
    });

    it("come from a service only where the plugin has one", () => {
        for (const { name, manifest, type, entry } of declared) {
            if (entry.from === "service") {
                expect(
                    manifest.backend,
                    `${name}.${type} declares a service export but ${name} has no service to write it`
                ).toBeTruthy();
            }
        }
    });
});

/**
 * The pages the first-party plugins teach the agent from (ADR 0057).
 *
 * A skill fails **silently**: a body naming a step that has been renamed produces a graph the writer
 * refuses, in a turn nobody is watching, with an error about the step rather than about the page that
 * sent it there. There is no way to notice from the product. So the ids a body names are checked
 * here, in a diff, which is the same argument the risk-class test above makes about a capability
 * nobody classified.
 *
 * What can be checked purely is what a plugin says about **itself** plus what the platform declares.
 * An `operate:` id names an operation whose existence depends on what is installed, so those are
 * checked against a real registry in `workflows.integration.test.ts` — for the platform's own skills,
 * which are the ones that ship with every deployment.
 */
/**
 * The rows whose name and place are decided somewhere else.
 *
 * The sidebar used to offer rename, the appearance dialog, cut and delete over every container in the
 * tree, which on these was between useless and untrue: a renamed wiki page was put back by the next
 * mirror pass, a custom icon on a RocketChat channel by the next, and a renamed mail *stuck* — the
 * worst of the three, because a message's title is its subject line and search, the agent and every
 * reply built from one then read a subject that mail does not have.
 *
 * The list below is therefore the inventory, written down. A plugin that starts mirroring something
 * new fails here until it has said so.
 */
describe("a derived type", () => {
    const typesOf = (manifest: (typeof manifests)[keyof typeof manifests]) =>
        manifest.containerTypes.map((type) => containerTypeManifestSchema.parse(type));

    const declared = Object.entries(manifests).flatMap(([name, manifest]) =>
        typesOf(manifest)
            .filter((type) => type.derived)
            .map((type) => `${name}.${type.type}`)
    );

    it("is exactly the containers this instance did not name", () => {
        expect(declared.sort()).toEqual([
            // The shelves the plugin files entries onto: a year, a month. The date names them.
            "calendar.calendar-period",
            // The mailbox's own folder names, the conversations' subjects, and the Subject header.
            "mail.mail-folder",
            "mail.mail-message",
            "mail.mail-thread",
            // The drawer the mirror puts the wiki's categories in, and one category: both named by
            // the wiki, and their contents are links it decides the membership of.
            "mediawiki.mediawiki-categories",
            "mediawiki.mediawiki-category",
            // The drawer the mirror puts the wiki's uploads in, and the articles themselves.
            "mediawiki.mediawiki-media",
            "mediawiki.mediawiki-page",
            // The room, the three headings rooms are filed under, a person, and what they said.
            "rocketchat.rocketchat-channel",
            "rocketchat.rocketchat-group",
            "rocketchat.rocketchat-message",
            "rocketchat.rocketchat-people",
            "rocketchat.rocketchat-user"
        ]);
    });

    /**
     * Not the account, the server or the site. Those are a connection the person made and named
     * themselves, and renaming or disconnecting one is the whole way to manage it — so the rule stops
     * at the root of each mirror rather than covering it.
     */
    it("is never the root a person configured", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            for (const type of typesOf(manifest)) {
                if (type.requiresConfiguration) {
                    expect(
                        type.derived,
                        `${name}.${type.type}: somebody typed this one's name into the configure dialog`
                    ).toBe(false);
                }
            }
        }
    });

    /** A duplicate of a mirror tracks nothing and is a record of nothing. */
    it("is never copyable", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            for (const type of typesOf(manifest)) {
                if (type.derived) {
                    expect(type.copyable, `${name}.${type.type}: a copy of a mirror is not a mirror`).toBe(false);
                }
            }
        }
    });
});

describe("a skill teaches something that exists", () => {
    const platformTriggerIds = new Set(platformTriggers.map((trigger) => trigger.id));

    /** Every constraint on a skill is a zod one — lengths, the id's shape — and `satisfies` checks none of them. */
    it("is a valid declaration in every first-party manifest", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            const parsed = pluginManifestSchema.safeParse(manifest);
            expect(parsed.success, `${name}: ${parsed.error?.message ?? ""}`).toBe(true);
        }
    });

    it("has an id no other plugin claims once it is namespaced", () => {
        const ids = Object.values(manifests).flatMap((manifest) =>
            (manifest.skills ?? []).map((skill) => `${manifest.id}/${skill.id}`)
        );
        expect(new Set(ids).size).toBe(ids.length);
    });

    /**
     * A worked example is the half of a skill a reference cannot have, and a JSON block with a comma
     * missing is a worked example that teaches a model to write invalid arguments.
     */
    it("has worked examples that are at least valid JSON", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            for (const skill of manifest.skills ?? []) {
                for (const [at, block] of fences(skill.body).entries()) {
                    expect(() => JSON.parse(block), `${name}/${skill.id}: json block ${at + 1}`).not.toThrow();
                }
            }
        }
    });

    it("names only triggers that exist — its own, or the platform's", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            const own = new Set((manifest.triggers ?? []).map((trigger) => trigger.id));
            for (const skill of manifest.skills ?? []) {
                for (const id of mentioned(skill.body, "trigger")) {
                    expect(
                        own.has(id) || platformTriggerIds.has(id),
                        `${name}/${skill.id} names trigger:${id}, which nothing declares`
                    ).toBe(true);
                }
            }
        }
    });

    /**
     * The one rule about a body's *content* that can be checked mechanically, and the one worth
     * checking: a skill says how, and what a caller may do is decided by the risk classes. A page
     * that restates a class is a second copy of a fact with one home, and it is the copy that will be
     * wrong after somebody changes the manifest.
     */
    it("does not restate what the classes decide", () => {
        for (const [name, manifest] of Object.entries(manifests)) {
            for (const skill of manifest.skills ?? []) {
                expect(
                    /\bwithout asking\b|\bruns without approval\b|\byou are allowed to\b/i.test(skill.body),
                    `${name}/${skill.id} states an operation's class; that is the manifest's job, not the page's`
                ).toBe(false);
            }
        }
    });
});

/** Every `.ts` and `.vue` file under a plugin's `src`. */
function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            return sources(path);
        }
        return /\.(ts|vue)$/.test(entry.name) ? [path] : [];
    });
}

/** The fenced ```json blocks of a body, which is where a worked example lives. */
function fences(body: string): string[] {
    return [...body.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]!);
}

/** Every `trigger:x` or `operate:x` named in a body, backticked or not. */
function mentioned(body: string, kind: "trigger" | "operate"): string[] {
    return [...body.matchAll(new RegExp(`${kind}:([A-Za-z0-9_.-]+)`, "g"))].map((match) => match[1]!);
}
