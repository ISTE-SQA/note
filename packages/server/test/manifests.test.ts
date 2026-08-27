import { describe, expect, it } from "vitest";
import { containerTypeManifestSchema, resolveRisk, type Risk } from "@note/protocol";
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

    it("publish nothing that reaches the outside world in a class below `never`", () => {
        // The pull/push line of ADR 0035, checked from the other end: these are the operations known
        // to put something into a system outside this one, named here rather than inferred, so that
        // a manifest quietly relaxing one of them is a failure and not a silent policy change.
        const push = [
            "mail:mail-draft.send",
            "mail:mail-message.read",
            "mail:mail-message.loadImages",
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
            "mediawiki:mediawiki-site.fetchAllPages": "confirm",
            "mediawiki:mediawiki-site.fetchEverything": "confirm",
            "mediawiki:mediawiki-site.refresh": "write",
            "mediawiki:mediawiki-site.stopFetching": "write",
            "rocketchat:contacts.search": "read",
            "rocketchat:contacts.sendInvitation": "never",
            "rocketchat:rocketchat-channel.fetchAll": "confirm",
            "rocketchat:rocketchat-channel.refresh": "write",
            "rocketchat:rocketchat-channel.stopFetching": "write",
            "rocketchat:rocketchat.startDirectMessage": "never",
            "table:table.fromCells": "write",
            "table:table.setCells": "write",
          }
        `);
    });
});

/**
 * What may be queued when there is no server (ADR 0043).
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
     * The two that are, and the reason they are the only two. Written as an expectation rather than
     * left implicit so that adding a third is a decision somebody makes in a diff — the ADR's list is
     * short because every entry is a message this product puts on somebody else's server.
     */
    it("is exactly the sends, across every first-party plugin", () => {
        const all = Object.entries(manifests).flatMap(([name, manifest]) =>
            (manifest.backend?.deferrable ?? []).map((action) => `${name}.${action}`)
        );
        expect(all.sort()).toEqual(["mail.send", "mail.sendInvitation", "rocketchat.send"]);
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
                manifest.backend?.baseUrl,
                `${name} declares textSummarisesChildren but has no service to project text from, so it does nothing`
            ).toBeTruthy();
        }
    });
});
