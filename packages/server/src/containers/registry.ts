import { placementAllowed } from "@note/container-model";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { containerFilterFields, containers, plugins } from "../db/schema.js";
import { badRequest } from "../http/errors.js";
import type { Logger } from "../logger.js";
import { manifestOf } from "../plugins/manifest.js";
import type {
    CapabilityDeclaration,
    ContainerAction,
    ContainerExportDeclaration,
    ContainerTypeManifest
} from "@note/protocol";

/**
 * What container types exist, and where each may be created.
 *
 * The set is assembled from the installed, enabled plugins plus a small built-in floor, and resolution
 * is **by type, never by plugin id**. A container records the plugin that created it for provenance,
 * but the type is what decides how it behaves — otherwise moving a type between plugins, or shipping a
 * replacement for one, would need a data migration.
 */
export interface ContainerTypeDescriptor {
    type: string;
    pluginId: string;
    /** Human-readable, used by the sidebar's "new…" menu. */
    label: string;
    /** Default lucide icon name. */
    icon: string;
    /** The plugin's own glyph, as lucide-grid path data, if it ships one. See the manifest schema. */
    iconPaths?: string[];
    /**
     * Parent types a container of this type may live under — created *or* moved. `"*"` means anywhere
     * the user has edit permission; an empty list means it is never placed through the UI (only by
     * its plugin). See {@link contains} for the other half of the rule.
     */
    creatableIn: string[];
    /** Child types this one will hold. `"*"` means anything the child's own rule allows. */
    contains: string[];
    /**
     * Whether a "New…" menu offers it. Not the same question as whether it may be placed: a `link`
     * goes anywhere its parent will take one and is never *asked* for, it is made by dropping
     * something. For a plugin's types the two answers coincide — an empty `creatableIn` is how a
     * manifest says "only my own code creates these" — and this is derived from it.
     */
    offered: boolean;
    /** Whether a link to this type may be placed where the type itself may not go. */
    referencable: boolean;
    /** Whether a container of this type may be duplicated. */
    copyable: boolean;
    /** Types that need a configuration step before they exist (mail account, wiki URL). */
    requiresConfiguration: boolean;
    /**
     * The CRDT layout the type's content uses, e.g. `document@1`. Absent for a type with no content
     * of its own. The platform reads and writes exactly one of these itself (ADR 0001) and treats the
     * rest as bytes belonging to their plugin.
     */
    crdtSchema?: string;
    /**
     * The platform is the **only** writer of this type's content document, so the sync gateway refuses
     * an `update` frame for one from a user connection (ADR 0009's "nothing is ever deleted by
     * editing", enforced rather than merely unimplemented).
     *
     * A `chat` is the case this exists for. Its transcript became an ordinary Loro document, and a
     * content document is writable by anyone holding `edit` — which on a *shared* chat would let a
     * second person rewrite what the first one asked the assistant. The rows it replaced had no such
     * door: there was no API that edited a past message, and the guarantee was held up by the absence
     * of one. Absence stops being an argument the moment the transcript is a document like any other,
     * so the refusal is written down here instead.
     *
     * Not the same claim as {@link derived}, which is about who decides a container *exists* and is
     * advisory in the shell. This one is enforced on the wire.
     */
    serverAuthored?: boolean;
    /** JSON Schema for `container.config` — what the shell asks before creating one. */
    configSchema?: Record<string, unknown>;
    /**
     * Which of those properties are credentials (ADR 0010). The platform strips them out of `config`
     * on the way in and keeps them encrypted where no client can read them back.
     */
    secrets: string[];
    /**
     * Pure structure: a container of containers with no view of its own. The shell expands these
     * instead of opening them. Declared per type in the manifest — see `containerTypeManifestSchema`.
     */
    structural: boolean;
    /**
     * Something other than the user decides this container exists, what it is called and where it
     * sits — a mirrored mail, a wiki page, a section of a document. The shell offers no rename, no
     * appearance, no cut and no delete over one. Declared per type in the manifest, where the
     * reasoning is.
     *
     * **Delete is the one part of that the server enforces**, and it enforces it against people
     * rather than against the type: `ContainerService.remove` refuses a derived container to a user
     * actor and allows it to the plugin that owns the type, because the mirror deleting a message the
     * remote server dropped is the mirror doing its job. The manifest's own note that this "is not
     * enforcement" is about rename, where the server cannot tell a mirror's write from a person's;
     * for delete it can, because {@link Actor} says which one is asking.
     *
     * Trashing one is not a delete of it: a mirrored message goes to the trash with the account above
     * it, because that is collateral of a delete whose subject was the account.
     */
    derived: boolean;
    /**
     * What deleting one of these means when a **person** asks (ADR 0123).
     *
     * `trash` is the default and the answer for almost everything. `immediate` deletes outright, with
     * no trash entry and no way back, and the shell confirms first — which is the whole of what makes
     * it acceptable. `link` is the built-in case: a link is a second name for something, deleting the
     * name leaves the thing, and a trash entry for a name is a row that restores a pointer to
     * wherever its target has got to since.
     */
    deletion: "trash" | "immediate";
    /** A `config` key whose `true` leaves the row out of the sidebar (ADR 0155). See the manifest. */
    hiddenBy?: string;
    /**
     * This type is an application over everything beneath it (ADR 0028): opening anything in its
     * subtree opens **it**, and hands it what was asked for through `reveal`. Declared per type in
     * the manifest.
     */
    openCapture: boolean;
    /**
     * This type's text projection summarises what is inside it, so **only its title is indexed**.
     *
     * A transcript, a conversation, a bibliography: right for the agent, wrong for the index, because
     * every word of it is already indexed under the container that said it. Declared per type in the
     * manifest — see `containerTypeManifestSchema.textSummarisesChildren` for the reasoning.
     */
    textSummarisesChildren: boolean;
    /**
     * This type's title is the opening of its own text rather than a name, so search ranks it as text
     * (`nameTierSql`, `rankSql`). Declared per type in the manifest, where the reasoning is.
     */
    titleIsExcerpt: boolean;
    /** Config paths a listing's filter matches besides the title (the manifest's `filterFields`). */
    filterFields: string[];
    /**
     * Context-menu items the owning plugin adds to this type (ADR 0023). Empty for the built-in
     * floor: the platform's own types have no service to forward an action to.
     */
    actions: ContainerAction[];
    /**
     * Capabilities the owning plugin publishes for this type. Carried here so that the server
     * can read them at all: the capability registry is browser-side, and until ADR 0035 nothing on
     * this side had a reason to know a plugin verb existed. `invoke_capability` is that reason.
     */
    capabilities: CapabilityDeclaration[];
    /**
     * The exports this type makes without a browser — its stored blob, or its plugin's service (ADR
     * 0006). Empty for the built-in floor and for any type that declares none: those are rendered.
     */
    exports: ContainerExportDeclaration[];
    /**
     * JSON Schemas for what the **agent** may write when it creates or edits one of these.
     *
     * This is the agent's only door into a type's own content and configuration, and what a schema
     * omits the agent cannot write — which is a design tool rather than an oversight. `calendar-event`
     * offers title, start, end, allDay, location and notes and deliberately no `invitees`, so the
     * agent can put an appointment in a calendar and cannot address one to anybody (ADR 0035).
     */
    agentSchema?: { create?: Record<string, unknown>; edit?: Record<string, unknown> };
}

/**
 * The floor: the types the **platform itself** provides, which are therefore present on a fresh
 * instance with no plugins installed at all.
 *
 * A `directory` is what the tree is made of — the seed script creates one before any plugin exists. A
 * `chat` is the AI agent, which is a core platform feature rather than a plugin: its
 * content is a message tree the server owns, its tools are the platform's own API, and a plugin could
 * not be given the one thing it would need (the user's whole ACL) without breaking the rule that no
 * plugin ever gets it. `link` is a second name for a container that lives somewhere else, and is core
 * for the same reason the chat is.
 */
const builtIn: ContainerTypeDescriptor[] = [
    {
        type: "directory",
        pluginId: "note.core",
        label: "Directory",
        icon: "folder",
        creatableIn: ["directory"],
        contains: ["*"],
        offered: true,
        referencable: true,
        // Copying a place means copying everything in it, and copy is shallow (see
        // `ContainerService.copy`). An empty directory named after a full one helps nobody.
        copyable: false,
        requiresConfiguration: false,
        secrets: [],
        structural: true,
        derived: false,
        deletion: "trash",
        openCapture: false,
        textSummarisesChildren: false,
        titleIsExcerpt: false,
        filterFields: [],
        actions: [],
        capabilities: [],
        exports: []
    },
    {
        type: "chat",
        pluginId: "note.core",
        label: "Chat",
        icon: "sparkles",
        // The transcript is a CRDT the platform owns and reads (`chat-document.ts`), which is the
        // third such layout after `document@1` and `workflow@1`. It used to be `chat` and
        // `chat_message` rows — the one exception to content living in a CRDT, and no longer an exception.
        crdtSchema: "chat@1",
        // ...and the platform is its only writer. See `serverAuthored` for why that has to be a rule
        // on the wire rather than a consequence of there being no route.
        serverAuthored: true,
        // Any folder. A conversation is usually *about* something and belongs beside it; which
        // folder new chats land in when nobody says is a per-user preference now
        // (`UserSettings.defaultChatFolderId`), not a container type of its own.
        creatableIn: ["directory"],
        // What was said in it, written into ordinary documents (ADR 0009). A `document` names `"*"` in
        // its `creatableIn`, so this also means a page may be filed inside a conversation by hand,
        // which is the right answer for the notes somebody takes about one.
        contains: ["document"],
        offered: true,
        // A conversation is often *about* something, and belongs next to it as well as in the folder
        // it was started from. That second place is a link.
        referencable: true,
        // A transcript is a record of what was said. A duplicate of it is a record of nothing.
        copyable: false,
        requiresConfiguration: false,
        secrets: [],
        structural: false,
        derived: false,
        deletion: "trash",
        openCapture: false,
        textSummarisesChildren: false,
        titleIsExcerpt: false,
        filterFields: [],
        actions: [],
        capabilities: [],
        exports: []
    },
    {
        type: "document.section",
        pluginId: "note.core",
        label: "Section",
        icon: "heading",
        /**
         * Never placed by a person (ADR 0011). A section exists because a heading was typed and stops
         * existing when that heading is deleted, so there is nothing for a "New…" menu, a paste or the
         * agent to do here — `DocumentProjection` is the only writer. `creatableIn: []` is how a type
         * says that, and it is checked by `assertCreatableIn` like every other placement.
         */
        creatableIn: [],
        // What a section holds is what is written under its heading, which is anything a document
        // holds — a table, a file, another document.
        contains: ["*"],
        offered: false,
        // Pointing at a part of a page is the common half of "see the deployment notes".
        referencable: true,
        // A section's content is its document's. A copy would be a row naming a range of somebody
        // else's text, which is a link with the word "copy" on it.
        copyable: false,
        requiresConfiguration: false,
        secrets: [],
        // Not structural: a section has something to show — the slice of the document under its
        // heading — so clicking one opens it rather than merely expanding it.
        structural: false,
        // The heading decides it. `DocumentProjection` rewrites a section's title whenever the
        // heading above it changes (see `containers/projection.ts`), so a rename typed in the
        // sidebar survives exactly until the next time anybody touches the document.
        derived: true,
        deletion: "trash",
        openCapture: false,
        textSummarisesChildren: false,
        titleIsExcerpt: false,
        filterFields: [],
        actions: [],
        capabilities: [],
        exports: []
    },
    {
        type: "document.code",
        pluginId: "note.core",
        label: "Code block",
        icon: "code",
        /**
         * Never placed by a person, exactly as a section is not (ADR 0084). A code block exists
         * because a fence was typed and stops existing when it is deleted, so there is nothing here
         * for a "New…" menu, a paste or the agent to do — `DocumentProjection` is the only writer.
         */
        creatableIn: [],
        /**
         * Nothing. A fence holds characters: a container inside one would have to be written as an
         * embed, and an `!embed[…]` between two backticks is text *about* an embed — which is the
         * same rule `findEmbeds` follows when it refuses to mirror one.
         */
        contains: [],
        offered: false,
        /** "The deploy script" is a thing people point at, which is the whole reason for this type. */
        referencable: true,
        /**
         * A block's content is its document's. A copy would be a row naming a range of somebody else's
         * text, which is a link with the word "copy" on it — the same answer a section gives.
         */
        copyable: false,
        requiresConfiguration: false,
        secrets: [],
        /** It has something to show — the fence's contents — so clicking one opens it. */
        structural: false,
        // The fence decides it, by the same writer and on the same terms as a section.
        derived: true,
        deletion: "trash",
        openCapture: false,
        textSummarisesChildren: false,
        titleIsExcerpt: false,
        filterFields: [],
        actions: [],
        capabilities: [],
        exports: []
    },
    {
        /**
         * A workflow (ADR 0037) — core for the same reason the chat is.
         *
         * Its runner calls the operation registry as the person who owns it, which is the user's whole
         * ACL: the one thing no plugin may ever be handed. A workflow plugin would need it
         * to do anything at all, so there is no version of this that lives outside the platform. The
         * canvas is in the shell for the same reason the chat's composer is (`core-views.ts`).
         */
        type: "workflow",
        pluginId: "note.core",
        label: "Workflow",
        icon: "workflow",
        // The graph is a CRDT the platform owns and reads (`workflow-document.ts`), which is the
        // second such layout after `document@1` and for the same reason: the server executes it.
        crdtSchema: "workflow@1",
        // Any folder. A workflow is usually *about* something and belongs beside it.
        creatableIn: ["directory"],
        contains: [],
        offered: true,
        referencable: true,
        // Copying one is a reasonable thing to want — a graph is a starting point for the next graph —
        // and the copy arrives **switched off**: the source's document is imported whole, `enabled`
        // included, so the copy hook sets it back to false (`switchOffCopy`, security review
        // 2026-12-14 M12). It has no enabler either, because an import is not a person turning it on,
        // so it subscribes to nothing until somebody does — and then it runs as them (ADR 0112).
        copyable: true,
        requiresConfiguration: false,
        secrets: [],
        structural: false,
        derived: false,
        deletion: "trash",
        openCapture: false,
        textSummarisesChildren: false,
        titleIsExcerpt: false,
        filterFields: [],
        actions: [],
        capabilities: [],
        exports: []
    },
    {
        type: "link",
        pluginId: "note.core",
        label: "Link",
        icon: "link",
        // Anywhere the parent will take one — which is the parent's `contains` rule, checked the same
        // way as for anything else, so a table refuses a link to a document like it refuses the
        // document. It is never in a "New…" menu: a link is made by dropping something, not by asking.
        creatableIn: ["*"],
        contains: [],
        offered: false,
        referencable: false,
        copyable: false,
        requiresConfiguration: false,
        secrets: [],
        structural: false,
        derived: false,
        // Deleting a link deletes a **name**, and the thing it named stays where it is — so there is
        // nothing for a trash entry to hold, and one would be worse than nothing: restoring a name a
        // week later points it at wherever its target has got to since, which is not where it was.
        // The shell confirms instead (ADR 0123).
        deletion: "immediate",
        openCapture: false,
        textSummarisesChildren: false,
        titleIsExcerpt: false,
        filterFields: [],
        actions: [],
        capabilities: [],
        exports: []
    }
];

/**
 * The types the platform provides itself — the only ones a plugin may say it `renders` (ADR 0052).
 *
 * A plugin claiming to draw *another plugin's* type would be a takeover the owner never agreed to,
 * so the registry refuses it at install. Claiming one of these is the arrangement the workflow canvas
 * and the agent's chat are built on: the platform creates and executes the container, a bundle draws
 * it.
 */
export function platformContainerTypes(): string[] {
    return builtIn.map((descriptor) => descriptor.type);
}

/** The registry's descriptor for a type a plugin's manifest declares, owned by that plugin. */
function descriptorOf(declared: ContainerTypeManifest, pluginId: string): ContainerTypeDescriptor {
    return {
        type: declared.type,
        pluginId,
        label: declared.name,
        icon: declared.icon,
        iconPaths: declared.iconPaths,
        creatableIn: declared.creatableIn,
        contains: declared.contains,
        // Declared when the two answers differ — a mail message may be placed in a thread
        // and is never asked for — and otherwise derived: an empty `creatableIn` is a
        // manifest saying "only my own code creates these", which is the same sentence as
        // "do not offer it".
        offered: declared.offered ?? declared.creatableIn.length > 0,
        referencable: declared.referencable,
        copyable: declared.copyable,
        requiresConfiguration: declared.requiresConfiguration,
        structural: declared.structural,
        derived: declared.derived,
        deletion: declared.deletion,
        hiddenBy: declared.hiddenBy,
        textSummarisesChildren: declared.textSummarisesChildren,
        titleIsExcerpt: declared.titleIsExcerpt,
        filterFields: declared.filterFields,
        openCapture: declared.openCapture,
        crdtSchema: declared.crdt?.schema,
        configSchema: declared.configSchema,
        secrets: declared.secrets,
        actions: declared.actions,
        capabilities: declared.capabilities,
        exports: declared.exports,
        agentSchema: declared.agentSchema
    };
}

/** Each type that declares filter fields, mapped to its paths. */
function wantedFilterFields(map: Map<string, ContainerTypeDescriptor>): Map<string, string[]> {
    const wanted = new Map<string, string[]>();
    for (const descriptor of map.values()) {
        if (descriptor.filterFields.length > 0) {
            wanted.set(descriptor.type, descriptor.filterFields);
        }
    }
    return wanted;
}

/** The types whose wanted filter fields differ from the rows held for them, including new and dropped ones. */
function changedFilterTypes(
    wanted: Map<string, string[]>,
    held: ReadonlyArray<{ type: string; paths: string[] }>
): Set<string> {
    const changed = new Set<string>();
    for (const row of held) {
        if (wanted.get(row.type)?.join("\n") !== row.paths.join("\n")) {
            changed.add(row.type);
        }
    }
    for (const type of wanted.keys()) {
        if (!held.some((row) => row.type === type)) {
            changed.add(type);
        }
    }
    return changed;
}

/** The container types this instance knows — built-in and from enabled plugins — cached until a plugin changes. */
export class ContainerTypeRegistry {
    /**
     * Read on nearly every container write, so it is cached rather than queried each time, and
     * invalidated by the plugin registry on any change. There is no TTL: a stale cache here would let
     * a disabled plugin keep accepting new containers.
     */
    private cache: Map<string, ContainerTypeDescriptor> | undefined;
    /** The last {@link syncFilterFields}, so that two loads in a row write the table one at a time. */
    private filterSync: Promise<void> = Promise.resolve();

    constructor(
        private readonly db: Database,
        private readonly log: Logger
    ) {}

    invalidate(): void {
        this.cache = undefined;
    }

    /**
     * Loads the map if it is cold. Callers that are about to run inside a transaction warm it first,
     * so the transaction never waits on a second connection from the same pool.
     */
    async ready(): Promise<Map<string, ContainerTypeDescriptor>> {
        if (this.cache) {
            return this.cache;
        }

        const map = new Map(builtIn.map((descriptor) => [descriptor.type, descriptor]));
        const rows = await this.db
            .select()
            .from(plugins)
            .where(eq(plugins.enabled, true))
            .orderBy(plugins.createdAt, plugins.id);

        for (const row of rows) {
            for (const declared of manifestOf(row).containerTypes) {
                const existing = map.get(declared.type);
                if (existing && existing.pluginId !== "note.core") {
                    // Two plugins claiming one type is a packaging mistake. The one installed first
                    // keeps it, so the answer does not change under whoever happens to reinstall.
                    this.log.warn(
                        { type: declared.type, owner: existing.pluginId, other: row.id },
                        "two plugins declare the same container type; ignoring the later one"
                    );
                    continue;
                }
                // A plugin beats the built-in floor: shipping a real `directory` implementation is a
                // supported thing to do, and it must not have to fight the fallback.
                map.set(declared.type, descriptorOf(declared, row.id));
            }
        }

        this.cache = map;
        // Off the caller's path: a type's fields changing refills its rows, which for mail is a
        // mailbox's worth of updates, and nobody loading the registry is waiting on that.
        this.filterSync = this.filterSync
            .then(() => this.syncFilterFields(map))
            .catch((error: unknown) => {
                this.log.warn({ err: error }, "could not bring the filter fields up to date");
            });
        return map;
    }

    /** Resolves once the registry is loaded and its filter fields are in `container_filter_field`. */
    async filterFieldsSynced(): Promise<void> {
        await this.ready();
        await this.filterSync;
    }

    /**
     * Writes each type's `filterFields` where the `filter_text` trigger reads them, and recomputes the
     * rows of every type whose fields changed (`drizzle/0010_container_filter_text.sql`).
     *
     * Only what differs is written, so the load that follows every plugin sync costs one small read
     * when no manifest changed its fields — which is nearly always. The refill walks the type's rows
     * by id, a thousand at a time, and writes only those whose text actually differs: setting the
     * column to anything makes the trigger compute it, and a row whose text is unchanged would
     * otherwise take a new `rev` (the rev trigger lets a write through unrecorded only when
     * `filter_text` is all it changed). Links follow their targets through the trigger.
     */
    private async syncFilterFields(map: Map<string, ContainerTypeDescriptor>): Promise<void> {
        const wanted = wantedFilterFields(map);
        const held = await this.db.select().from(containerFilterFields);
        const changed = changedFilterTypes(wanted, held);
        if (changed.size === 0) {
            return;
        }

        const types = [...changed];
        await this.db.transaction(async (tx) => {
            await tx.delete(containerFilterFields).where(inArray(containerFilterFields.type, types));
            const rows = types.flatMap((type) => {
                const paths = wanted.get(type);
                return paths ? [{ type, paths }] : [];
            });
            if (rows.length > 0) {
                await tx.insert(containerFilterFields).values(rows);
            }
        });

        const refilled = await this.refillFilterText(types);
        this.log.info({ types, refilled }, "filter fields changed; recomputed what a folder's filter matches");
    }

    /**
     * Recomputes `filter_text` for every non-link container of these types, a thousand ids at a time,
     * writing only the rows whose text differs. Resolves to how many rows were written.
     */
    private async refillFilterText(types: string[]): Promise<number> {
        let refilled = 0;
        let after: string | undefined;
        for (;;) {
            const batch = await this.db
                .select({ id: containers.id })
                .from(containers)
                .where(
                    and(
                        inArray(containers.type, types),
                        isNull(containers.linkTargetId),
                        after ? gt(containers.id, after) : undefined
                    )
                )
                .orderBy(containers.id)
                .limit(1000);
            if (batch.length === 0) {
                break;
            }
            after = batch[batch.length - 1]!.id;
            const updated = await this.db
                .update(containers)
                .set({ filterText: null })
                .where(
                    and(
                        inArray(
                            containers.id,
                            batch.map((row) => row.id)
                        ),
                        sql`${containers.filterText} is distinct from note_filter_text(${containers.type}, ${containers.title}, ${containers.config})`
                    )
                )
                .returning({ id: containers.id });
            refilled += updated.length;
        }
        return refilled;
    }

    async describeType(type: string): Promise<ContainerTypeDescriptor> {
        const descriptor = (await this.ready()).get(type);
        if (!descriptor) {
            throw badRequest(`Unknown container type: ${type}`);
        }
        return descriptor;
    }

    async knownTypes(): Promise<ContainerTypeDescriptor[]> {
        return [...(await this.ready()).values()];
    }

    /**
     * Whether the platform is the only writer of this container's content document.
     *
     * By id rather than by type because the one caller — the sync gateway — is holding a container id
     * and a frame, and looking the type up itself would put a second query for the same row in a
     * second place. A container that does not exist, or whose type is not registered, answers `false`:
     * this guard refuses writes, and the checks that refuse *unknown* containers are `subscribe`'s
     * and `require`'s, which have already run by the time a frame reaches here.
     */
    async serverAuthored(containerId: string): Promise<boolean> {
        const [row] = await this.db
            .select({ type: containers.type })
            .from(containers)
            .where(eq(containers.id, containerId))
            .limit(1);
        if (!row) {
            return false;
        }
        return (await this.ready()).get(row.type)?.serverAuthored === true;
    }

    /** The types the sidebar may offer under a parent of the given type. */
    async creatableIn(parentType: string): Promise<ContainerTypeDescriptor[]> {
        const parent = (await this.ready()).get(parentType);
        return (await this.knownTypes()).filter(
            (descriptor) => descriptor.offered && this.allows(descriptor, parent, parentType)
        );
    }

    /**
     * Both halves of the containment rule, which is `container-model`'s since ADR 0037: the
     * child says where it goes, the parent says what it takes, and a placement needs both. The shell
     * and the workflow planner ask the same function, so what the canvas underlines in red before a
     * run is what this refuses during one.
     */
    private allows(
        child: ContainerTypeDescriptor,
        parent: ContainerTypeDescriptor | undefined,
        parentType: string
    ): boolean {
        return placementAllowed({ type: child.type, describes: child }, { type: parentType, describes: parent });
    }

    /**
     * Refuses a placement that breaks either half. Called on create and on move alike: "where may this
     * live" is one question, and a move that lands somewhere a create would have been refused would
     * leave the tree in a state the rules say cannot exist.
     */
    async assertCreatableIn(type: string, parentType: string): Promise<ContainerTypeDescriptor> {
        const descriptor = await this.describeType(type);
        const parent = (await this.ready()).get(parentType);
        if (!this.allows(descriptor, parent, parentType)) {
            throw badRequest(
                `A ${descriptor.label} cannot be put inside a ${parent?.label ?? parentType}. ` +
                    this.whereItGoes(descriptor, parent, parentType)
            );
        }
        return descriptor;
    }

    /**
     * The half of the rule that refused, said as the thing to do instead.
     *
     * A refusal that only says no costs the caller a round to learn nothing — which matters most for
     * the assistant, whose turn is six rounds long and who has no other way to find out where a
     * `mail-draft` may live. This is `write_workflow`'s lesson from ADR 0057 applied to placement: a
     * refusal that teaches can be answered on the next call, and one that does not is where a turn
     * ends. It is the same sentence in the sidebar's error toast, where it is no less useful.
     *
     * Type ids rather than labels, because an id is what a caller passes back.
     */
    private whereItGoes(
        child: ContainerTypeDescriptor,
        parent: ContainerTypeDescriptor | undefined,
        parentType: string
    ): string {
        const goes = child.creatableIn.includes("*") || child.creatableIn.includes(parentType);
        if (!goes) {
            return child.creatableIn.length > 0
                ? `A ${child.type} goes inside: ${child.creatableIn.join(", ")}.`
                : `A ${child.type} is made by its own plugin and cannot be placed from outside it.`;
        }
        // The child would go anywhere; it is the parent that does not take this one.
        const takes = parent?.contains ?? [];
        return takes.length > 0
            ? `A ${parentType} holds: ${takes.join(", ")}.`
            : `A ${parentType} holds nothing; it is not a place to put things.`;
    }
}
