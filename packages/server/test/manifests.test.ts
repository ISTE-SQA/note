import { describe, expect, it } from "vitest";
import { containerTypeManifestSchema, resolveRisk, type Risk } from "@note/protocol";
import { manifest as calendar } from "../../plugins/calendar/manifest.js";
import { manifest as chat } from "../../plugins/chat/manifest.js";
import { manifest as directory } from "../../plugins/directory/manifest.js";
import { manifest as document } from "../../plugins/document/manifest.js";
import { manifest as excalidraw } from "../../plugins/excalidraw/manifest.js";
import { manifest as file } from "../../plugins/file/manifest.js";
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
            "calendar:calendar.createEvent": "write",
            "calendar:calendar.readInvitation": "read",
            "file:file.create": "write",
            "literature:literature.fetchPdf": "confirm",
            "literature:literature.fromBibtex": "write",
            "mail:contacts.search": "read",
            "mail:contacts.sendInvitation": "never",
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
