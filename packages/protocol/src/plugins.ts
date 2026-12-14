import { z } from "zod";
import { permissionLevels } from "./containers.js";
import { idSchema } from "./ids.js";
import { riskSchema } from "./risk.js";
import { containerChangedSchema } from "./sync.js";

/**
 * The plugin manifest and the registry DTOs around it.
 *
 * A plugin is identified by a **URL**. Installing it fetches `<url>/plugin.json`, validates it with
 * {@link pluginManifestSchema} and stores the result; from then on the platform serves the plugin's
 * assets from its own origin through `/api/plugins/:pluginId/assets/*`. Nothing in the browser ever
 * talks to the plugin's origin directly — that is what keeps `connect-src 'self'` truthful.
 */

/** A JSON Schema document. The platform never interprets these; the settings dialog renders them. */
export const jsonSchemaSchema = z.record(z.string(), z.unknown());
export type JsonSchema = z.infer<typeof jsonSchemaSchema>;

/**
 * Asset paths are absolute-but-origin-relative (`/assets/x-a1b2.js`) and are resolved against the
 * plugin's base URL by the proxy. Rejecting schemes and traversal here means the proxy has one job
 * — fetch — and cannot be talked into fetching something else (an SSRF through a crafted manifest).
 */
const assetPath = z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => value.startsWith("/"), { message: "Asset paths must start with /" })
    .refine((value) => !value.includes(".."), { message: "Asset paths may not traverse upwards" })
    .refine((value) => !/^\/\//.test(value), { message: "Asset paths may not be protocol-relative" });

/** Same as {@link assetPath} but allows a single trailing `*` so a manifest can allowlist a folder. */
const assetGlob = assetPath;

/**
 * The namespace of the actions only the **platform** sends a service: `container.toText`,
 * `container.export`, `container.search`, `container.mirror`, and whatever joins them.
 *
 * The platform sends them after a check of its own — a ticket for a composed read, the instance's
 * upstream-search switch, an ACL walk on the container it names — and a service answers them as
 * though that check was made. So no person may send one through the plugin RPC route, and no manifest
 * may declare an action or a capability in the namespace, which would put it in a menu or in the
 * assistant's reach (security review 2026-12-14, M1).
 */
export const platformActionPrefix = "container.";

/** Whether `action` is one only the platform may send a service; see {@link platformActionPrefix}. */
export function isPlatformAction(action: string): boolean {
    return action.startsWith(platformActionPrefix);
}

/** The refusal a manifest gets for declaring a name in the platform's namespace. */
const notPlatformAction = {
    message: `Names starting "${platformActionPrefix}" are the platform's own`
};

export const capabilityDeclarationSchema = z.object({
    /** Dotted, globally unique: `calendar.createEvent`. Requested by name through the platform. */
    name: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/, "Capability names look like `calendar.createEvent`")
        .refine((name) => !isPlatformAction(name), notPlatformAction),
    description: z.string().max(2000).optional(),
    /** JSON Schema for `invoke`'s argument. Advisory: the provider validates, the platform routes. */
    argsSchema: jsonSchemaSchema.optional(),
    /**
     * This one may only be reached from something a **person** did — the spelling of
     * `risk: "never"` for a capability, kept because it says the useful thing: not "this is
     * dangerous" but "a person must be the one who did it".
     *
     * It is on the declaration rather than in the agent because the plugin is what knows: only the
     * mail plugin can say that `mail.sendInvitation` puts a message on somebody else's mail server.
     */
    humanOnly: z.boolean().optional(),
    /**
     * This one is implemented **in the browser** and there is no service handler for it.
     *
     * A statement about where the code is, not about who may call it — which is why it is not
     * {@link humanOnly}, whose answer happens to be the same and whose reason is not. What it buys is
     * that the assistant is not offered it: `invoke_capability` goes to the plugin's service over
     * `/rpc`, and the server has no page, so a capability that only a component implements answered
     * "the service refused that action" for every turn that reached for one. A door with nothing
     * behind it costs a round and teaches the model nothing, which is the thing ADR 0057 is about.
     *
     * `table.fromCells` is the case: it is what a person's paste calls, and `table.setCells` is the
     * same work through a door a turn can open.
     */
    browserOnly: z.boolean().optional(),
    /**
     * How much this capability is trusted to do without being asked about (ADR 0035). Omitted means
     * `confirm` — it runs, and it stops to ask first — unless {@link humanOnly} or a send-shaped verb
     * closes it. See `resolveRisk`, which is the only thing that should read this field directly.
     */
    risk: riskSchema.optional()
});

export type CapabilityDeclaration = z.infer<typeof capabilityDeclarationSchema>;

/**
 * A menu item a plugin adds to one of its own container types (ADR 0023).
 *
 * The shell draws it in the container's context menu and, when it is chosen, calls the plugin's
 * service with {@link pluginRpcRequestSchema} — `id` *is* the action name. Nothing else about it is
 * the platform's business: what "Fetch the whole history" does is the plugin's, and the platform's
 * job is the same one it does for every other RPC, which is to check the caller's permission on the
 * container before forwarding.
 *
 * It exists because the useful actions of a mirror are the expensive ones — read this room to its
 * beginning, fetch every page of this wiki — and those must be *asked for*, by the person looking at
 * the container, rather than done on a timer. A view of one's own is not where they belong either: a
 * room is fetched from the tree, where it is one row among forty.
 */
export const containerActionSchema = z.object({
    /** The `action` sent to the plugin's service. Same shape as an RPC action, because it is one. */
    id: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[a-z][a-zA-Z0-9.]*$/, "Actions look like `send` or `folder.refresh`")
        .refine((id) => !isPlatformAction(id), notPlatformAction),
    /** The menu label, in the imperative: "Fetch the whole history". */
    name: z.string().min(1).max(120),
    /** Lucide icon name, as everywhere else in a manifest. */
    icon: z.string().min(1).max(120).default("play"),
    /** The tooltip. Where an expensive action says what it will cost. */
    description: z.string().max(500).optional(),
    /**
     * The question to ask before running it, when it should be asked at all. Present on anything
     * that makes a long series of requests to somebody else's server: the confirmation is the
     * difference between a menu item and an accident.
     */
    confirm: z.string().max(500).optional(),
    /** The permission the caller must hold on the container. Checked by the platform, as ever. */
    permission: z.enum(permissionLevels).default("edit"),
    /**
     * How much this action is trusted to do without being asked about (ADR 0035).
     *
     * **Not derivable from {@link permission}**, which is why it is a field of its own: `refresh`,
     * `stopFetching` and `mediawiki.refresh` all ask for `view` and all three do something. A
     * permission says who may ask; this says what happens. Omitted means `confirm`.
     */
    risk: riskSchema.optional()
});

export type ContainerAction = z.infer<typeof containerActionSchema>;

/**
 * One export a type makes **without a browser** (ADR 0006) — see `containerTypeManifestSchema.exports`.
 *
 * Declared, not answered by `exportFormats`, because the server has to route the job and has never
 * loaded a plugin's bundle: what a type *offers* stays a question the page answers per container;
 * which producer makes each file is a fact about the type the server can read.
 */
export const containerExportDeclarationSchema = z.discriminatedUnion("from", [
    z.object({
        /** The export in the blob's own content type is that blob. */
        from: z.literal("blob"),
        /** The `config` key naming the blob. It must also be referenced by the container, verified. */
        configKey: z.string().min(1).max(120)
    }),
    z.object({
        /** The plugin's service writes it, answering `container.export`. */
        from: z.literal("service"),
        /** What it writes. A pattern (`image/*`) is allowed and matched like an `accepts` entry. */
        mimeType: z.string().min(3).max(255)
    })
]);

export type ContainerExportDeclaration = z.infer<typeof containerExportDeclarationSchema>;

/**
 * What a type does with something **shared into Note** from another app (the Android share sheet) —
 * see `containerTypeManifestSchema.share`.
 */
export const containerShareDeclarationSchema = z.object({
    /** What it takes: text (and links, which arrive as text), files, or both. */
    accepts: z.array(z.enum(["text", "files"])).min(1),
    /** What choosing it does, as the share dialog says it: "Add to the document", "New message". */
    label: z.string().min(1).max(80)
});

export type ContainerShareDeclaration = z.infer<typeof containerShareDeclarationSchema>;

/**
 * The files a type can be **made from** — see `containerTypeManifestSchema.imports`.
 *
 * By extension and not by MIME type, because the one a browser reports for a dropped file is the
 * desktop's guess: a `.md` arrives as `text/markdown`, `text/x-markdown` or nothing at all depending
 * on the machine, and a `.hyl` or an `.excalidraw` is a type no desktop has heard of.
 */
export const containerImportDeclarationSchema = z.object({
    /**
     * Lower case, with the dot, matched against the end of the name — so `.excalidraw.svg` may be
     * named apart from `.svg`, and the longest one that matches decides between two types.
     */
    extensions: z
        .array(
            z
                .string()
                .max(40)
                .regex(/^(\.[a-z0-9]+)+$/, "Extensions look like `.md`")
        )
        .min(1)
        .max(20)
});

export type ContainerImportDeclaration = z.infer<typeof containerImportDeclarationSchema>;

export const containerTypeManifestSchema = z.object({
    type: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[a-z][a-z0-9-]*$/, "Container types are lowercase kebab-case"),
    name: z.string().min(1).max(200),
    /** Lucide icon name. */
    icon: z.string().min(1).max(120).default("box"),
    /**
     * A glyph of the plugin's own, for a type that no lucide icon describes.
     *
     * The `d` attributes of an icon drawn on lucide's grid — 24×24, stroked in `currentColor` at
     * width 2 with round caps and joins — which the shell renders as an `<svg>` with those attributes
     * and nothing else. It stands in for {@link icon} wherever a container of this type is drawn; the
     * lucide name stays required and is the fallback for anything that can only render a name.
     *
     * **Path data rather than markup**, and that is the whole security argument: a manifest is
     * supplied by a plugin and rendered in the shell's own DOM, so it may not contain elements. A
     * list of strings that end up in a `d` attribute cannot carry a script, a style or a foreign
     * object however it is written.
     */
    iconPaths: z.array(z.string().min(1).max(2000)).max(12).optional(),
    /**
     * Parent types a container of this type may live under — where it may be **created**, and equally
     * where it may be **moved**. `"*"` means anywhere the user may edit; an empty list means the type
     * is never placed by hand and is only created by its own plugin.
     *
     * Containment is declared from both ends and both have to agree: this says where a type may go,
     * {@link contains} says what a type will take. Two rules rather than one because the interesting
     * cases are one-sided — a table belongs in a document and nowhere else, whatever a directory is
     * willing to hold; a chats folder holds chats and nothing else, whatever a document is willing to
     * be put in.
     */
    creatableIn: z.array(z.string().min(1).max(120)).default([]),
    /**
     * Child types this type will hold. `"*"` — the default — means anything the other end allows.
     * An empty list means nothing: a leaf, whose content is its own rather than a place in the tree.
     */
    contains: z.array(z.string().min(1).max(120)).default(["*"]),
    /**
     * Whether a **link** to a container of this type may be put somewhere a container of this type
     * may not go. Dragging a chat into a directory does not move the chat out of its folder — it
     * leaves a link to it, which is how one conversation appears next to the work it is about.
     *
     * Off by default: a link is a second name for something, and a type that has not thought about
     * what that means for its content should not acquire one by accident.
     */
    referencable: z.boolean().default(false),
    /**
     * Whether a container of this type may be **copied**: duplicated by the sidebar's copy-paste, and
     * offered as something to copy at all. Off for types whose content is not theirs to duplicate —
     * a chat is a record of what was said, and a second copy of it is a record of nothing.
     */
    copyable: z.boolean().default(true),
    /**
     * Whether a "New…" menu offers this type. Defaults to "yes if it may be created anywhere at all".
     *
     * The two questions are not the same, and mail is where they come apart: a `mail-message` lives in
     * a thread and a `mail-folder` in an account — real containment, checked on every placement — and
     * neither is something a person asks for, because both arrive by mirroring. Deriving the answer
     * from an empty `creatableIn` would mean declaring that they belong nowhere, which is a lie the
     * containment rule would then enforce.
     */
    offered: z.boolean().optional(),
    /** Types that need a configuration step before the container exists (mail account, wiki URL). */
    requiresConfiguration: z.boolean().default(false),
    /**
     * JSON Schema for `container.config` — the questions a `requiresConfiguration` type is asked
     * before it exists, rendered as the create dialog and re-rendered to edit an account later.
     *
     * The platform stores the answers and never interprets them: what a host name means is the
     * plugin's business. What it *does* interpret is {@link secrets}.
     */
    configSchema: jsonSchemaSchema.optional(),
    /**
     * Which properties of {@link configSchema} are credentials (ADR 0010). Named here rather than
     * marked inside the schema so the rule is legible to the platform without walking a JSON Schema:
     * these are stripped out of `config` on the way in, encrypted, and stored where **no client can
     * read them back** — only the plugin's own service token can, and only for its own containers.
     *
     * A password in `config` would be returned with the container to every browser that can see it,
     * which is why this is a platform rule and not a plugin convention.
     */
    secrets: z.array(z.string().min(1).max(120)).default([]),
    /**
     * A type that is **a place**: it holds other containers rather than content of its own. A
     * directory is the obvious one, and a mail account or a wiki mirror is the same shape.
     *
     * **It is a claim about the gesture, and only that.** Clicking such a row in the sidebar expands
     * it instead of putting it in a tab, because what a place is mostly for is getting at what is
     * inside it. It is not a claim that there is nothing to see: the deliberate gesture — a
     * double-click, a search hit, `ui.open` — opens one, `render` is asked for `full` like any other
     * type, and a type that answers with nothing is listed *by the platform*, which draws the same
     * searchable listing a directory draws. The shell used to read this field as "there is no view to
     * open" and answer the gesture by revealing the row in the tree, which for a wiki category of four
     * hundred pages is the shell declining a question it can answer.
     *
     * `embed` was always still offered, because an embed is a listing inside somebody else's document
     * rather than a place you navigate to — a structural type with nothing to say there simply omits
     * `render`.
     *
     * It is declared here, in the manifest, rather than hard-coded against `"directory"`, because
     * the tree is open to plugins: a type that exists only to contain is a shape the platform has to
     * understand from anyone, not a property of the one type that shipped with it.
     */
    structural: z.boolean().default(false),
    /**
     * **Something other than the user decides this container exists, what it is called and where it
     * sits.** A mirrored mail, a wiki page, a chat message, a section of a document.
     *
     * The tree is full of containers a person did not make. Most of them arrive by mirroring — one-way
     * and last-write-wins, silently — and the rest are projections of something else in this
     * instance: a `document.section` exists because a heading was typed and is renamed by the
     * projection whenever that heading changes. What the two have in common is the thing the sidebar
     * needs to know: **the row's identity is not this instance's to edit.**
     *
     * The shell reads it as "do not offer to change or move this one". Rename, the appearance dialog,
     * Cut and Delete come off the context menu, because each of them either does nothing, is quietly
     * undone by the next sync, or takes a row out of a structure that is going to put it back. Before
     * this existed all four were offered on every row: renaming a wiki page was reverted on the next
     * mirror pass, a custom icon on a RocketChat channel on the next, and renaming a received mail
     * stuck — which is worse, because a `mail-message`'s title **is** its subject line, and everything
     * that reads one afterwards (search, the agent) was told a different subject than the mail has.
     *
     * Three things it deliberately does not mean.
     *
     * It does not mean read-only. A mirror's own actions stay — fetch this room's history, check for
     * changes — and so does everything the platform offers over a row rather than to it: a favourite
     * is this person's shortcut, and a link or an embed pointing here is made somewhere else.
     *
     * It does not stop things being **made inside** one. That is containment's question ({@link
     * contains}), and it is already answered: a reply drafted into a mirrored thread is exactly the
     * gesture mail is for. A type that holds nothing says so by holding nothing.
     *
     * It is **mostly** not enforcement. The mirror renames these containers constantly — that is its
     * job — so the server cannot refuse a rename without knowing who is asking. This is what the
     * *interface* offers, and the plugin that owns the type is the thing that keeps it true.
     *
     * **Delete is the exception, because there the server does know who is asking** (ADR 0123). A
     * person may not delete a derived container; the plugin that owns the type may, over its own
     * service token. Without that, `DELETE /api/containers/:id` was a door to a duplicate the shell
     * cannot make: a trashed mirror is invisible to the mirror that made it, so the next poll creates
     * a second one and the trash holds the first for a week.
     */
    derived: z.boolean().default(false),
    /**
     * What deleting one of these means, when a **person** asks for it.
     *
     * `trash` — the default — puts the container and everything under it in the trash, where it stays
     * for the instance's retention window and can be restored. `immediate` deletes it outright, with
     * no way back, and the shell confirms first.
     *
     * `immediate` is for a type whose deletion is not the loss of anything: the platform's `link` is
     * the case it exists for, because a link is a second name for something and deleting the name
     * leaves the thing where it was.
     *
     * It says nothing about a {@link derived} type, which cannot be deleted by a person at all, and
     * nothing about what happens when a container of this type goes to the trash **with its parent** —
     * that is collateral and always follows the subject, so a restore can put back what a delete took.
     */
    deletion: z.enum(["trash", "immediate"]).default("trash"),
    /**
     * A `config` key whose value `true` **leaves the row out of the sidebar** (ADR 0155).
     *
     * A mirror decides some of what it mirrors is not worth looking at — a mail folder the person
     * unticked, one that is empty on the server — and still has to keep the container, because what
     * is inside it is filed there and a hidden folder can be shown again. So the container stays and
     * the tree leaves it out, which is a question only the shell can answer and only if it is told
     * which key to read.
     *
     * Named here rather than hard-coded, for the reason {@link secrets} is: the platform interprets a
     * property only where a manifest has said which one. It is presentation and nothing more — search,
     * links, embeds and the agent still reach a hidden container, and the plugin's own views decide for
     * themselves.
     */
    hiddenBy: z.string().min(1).max(120).optional(),
    /**
     * This type is **an application over everything beneath it** (ADR 0028).
     *
     * A RocketChat message opened from anywhere opens the RocketChat client with that room and that
     * message showing, rather than opening one mirrored message on its own with no room around it,
     * no history above it and no composer below it. The same is true of a mail in its folder and a
     * citation in its library: the thing that knows how to *show* one of those is the application
     * over the subtree, and the message is a place inside it.
     *
     * It applies to every **programmatic** open — a search hit, an embedded container, a followed
     * reference, a notification, `ui.open`, a pasted link — and not to the two gestures where a
     * person pointed at one container and said "that one": the sidebar, and a drag into a pane. It
     * was `searchCapture` until ADR 0028 and applied to the first of those alone.
     *
     * Two things it deliberately does not mean.
     *
     * It does not change what a search **covers**. Open the channel itself and `Ctrl+F` searches that
     * channel; a container that captures its subtree's *results* has said nothing about scoping, and
     * conflating the two would make a captured subtree unsearchable from the inside.
     *
     * It does not change what the container **is**. A message is still `referencable`, so a link or
     * an embed pointing at one still resolves to the message. Capture is honoured on the search path
     * and nowhere else — it is a claim about a gesture, in ADR 0028's sense.
     *
     * Where two capturing types nest, the **outermost** wins: a channel is not a smaller RocketChat.
     * A type that declares this must implement `reveal` (ADR 0059), or capture is strictly worse than
     * not declaring it — the client opens and the container the user clicked on is thrown away.
     * `packages/server/test/manifests.test.ts` fails a declaration that does not.
     */
    openCapture: z.boolean().default(false),
    /**
     * This type's text projection is a **summary of what is inside it**, so only its title is indexed.
     *
     * A RocketChat channel's `toText` is its whole transcript; a mail thread's is the conversation; a
     * library's is its bibliography. Each of those is the right answer for the agent — "what is in
     * this room" is a question about the room — and the wrong thing to put in a search index, because
     * every word in it is already indexed under the container that actually said it. A word spoken
     * once in one message returned **two** hits: the message, and the room, whose snippet was a piece
     * of transcript that did not contain the search term at all. Clicking the second one opened the
     * room with no indication of where the match was, which is a row that costs a reader a click and
     * tells them nothing.
     *
     * The same rule the platform already applies to a listing (`projectForIndex`'s `children`
     * source), said by a type whose text is not a listing but is still derived from its children. It
     * changes **only indexing**: the projection is unchanged, so the agent, `read_container` and
     * export all still get the transcript.
     *
     * Not the same as {@link structural}, which is about what a single click on the row does. These
     * types have very good views — that is why the container is worth finding **by name**, which is
     * what the title row still does.
     */
    textSummarisesChildren: z.boolean().default(false),
    /**
     * This type's title is **the opening of its own text**, not a name, so search ranks it as text.
     *
     * A chat message has no subject, and the mirror titles one with its first line so that a row in the
     * tree or a result list says something. That line is not what anybody *called* the message, and
     * the search ranking treated it as if it were: any name hit ranks above every body hit
     * (`nameTierSql`), and the line counted twice besides — once as the title, once in the body it was
     * taken from. Searching "Alice" listed last year's "Alice, can you check…" above the room and the
     * person called Alice, which is the answer the search was for.
     *
     * So for these types the title takes no part in ranking: no name tier, no title weight, no run of
     * characters matched in it. The text is still matched and ranked as the body it is. It changes
     * only search — the tree, the result row and everything else still show the title.
     */
    titleIsExcerpt: z.boolean().default(false),
    /**
     * Config fields a folder's filter matches **besides the title**, as dotted paths into `config`
     * (`from`, `summary.latest.from`). A string or an array of strings at the path is matched; anything
     * else is not.
     *
     * The filter box over a listing (`GET /api/containers/:id/children?query=`) used to match the title
     * and nothing more, which for mail is the subject: looking for Bob's mail in a folder found the mails
     * with Bob in the subject and none of the ones Bob sent. What a row shows besides its title is the
     * plugin's to say, so the manifest names it. A link in the listing is matched by its target's
     * fields, as it is by its target's title.
     */
    filterFields: z
        .array(
            z
                .string()
                .max(120)
                .regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/)
        )
        .max(8)
        .default([]),
    /** Identifies the CRDT layout, e.g. `document@1`. The platform stores bytes; the plugin reads them. */
    crdt: z.object({ schema: z.string().min(1).max(120) }).optional(),
    /** JSON Schemas the AI agent uses to create and edit containers of this type. */
    agentSchema: z
        .object({
            create: jsonSchemaSchema.optional(),
            edit: jsonSchemaSchema.optional()
        })
        .optional(),
    capabilities: z.array(capabilityDeclarationSchema).default([]),
    /** Context-menu items for containers of this type; see {@link containerActionSchema}. */
    actions: z.array(containerActionSchema).default([]),
    /**
     * The exports of this type that are made **without a browser** (ADR 0006), in the order to try.
     *
     * An export used to be a job for the render service in every case, including the ones whose
     * bytes were never a picture: an event's iCalendar was written by a function on a page loaded in
     * headless Chromium, and a file's own bytes were read back out of the store by one. This is where a
     * type says it does not need that:
     *
     * - `{ from: "blob", configKey }` — the export in the blob's own type *is* the blob `config[configKey]`
     *   names. The platform answers with it at once: no job, no copy, no second reference.
     * - `{ from: "service", mimeType }` — the plugin's own service writes it, answering
     *   `container.export`. A service that is not there or does not answer hands the job on to the
     *   render service, where the page's `toExportBytes` still runs.
     *
     * Everything not declared here goes to the render service as it always did — a picture or a print
     * of `toExportable`, or a format only a browser can lay out.
     */
    exports: z.array(containerExportDeclarationSchema).default([]),
    /**
     * Whether a container of this type can be where a share lands (2026-09-25), and with what.
     *
     * Declared so the share dialog can offer exactly the containers that take what was shared without
     * loading every plugin to ask; the placing itself is the type's `acceptShare`, in its plugin. It
     * never sends anything: a share into a room or a mail account is a **draft**, which the person
     * then sends — the same line the agent is held to (CLAUDE.md §4.5), for the same reason.
     */
    share: containerShareDeclarationSchema.optional(),
    /**
     * Which files dropped on the sidebar become a container of this type rather than a `file`.
     *
     * A markdown file dropped into a folder is a page somebody wants to go on writing, not an
     * attachment to download and open elsewhere — and the same goes for a diagram's source or a
     * drawing saved from excalidraw.com. Declared so the shell can choose without loading every plugin
     * to ask; the reading itself is the type's `importFile`, and a type with none is not chosen.
     */
    imports: containerImportDeclarationSchema.optional()
});

export type ContainerTypeManifest = z.infer<typeof containerTypeManifestSchema>;

export const pluginFrontendSchema = z.object({
    /** ESM entry, content-hashed by the plugin's own build. */
    entry: assetPath,
    css: z.array(assetPath).default([]),
    /** Paths eligible for immutable caching in the service worker. */
    assets: z.array(assetGlob).default([]),
    /**
     * Every file the bundle is made of, named rather than matched.
     *
     * {@link assets} allowlists by prefix, which is everything a *proxy* needs: it is asked for one
     * file and only has to decide whether to fetch it. It is not enough for anything that must fetch
     * the bundle **before** it is asked for — the desktop app's offline copy is a cache of requests
     * that were actually made (ADR 0041), so a chunk nobody has triggered yet is a chunk that is not
     * there when the server goes away, and a plugin that code-splits then fails to load at exactly
     * the moment nothing can load it. A prefix cannot be enumerated and a plugin origin offers no
     * listing, so the list comes from the only thing that knows it: the bundler
     * (`scripts/vite-note-plugin.mjs`).
     *
     * Optional, and treated as "this plugin does not say" rather than "this plugin has no files": a
     * manifest written before this existed is not a claim that the bundle is one file.
     *
     * The ceiling is a ceiling on a row, not a judgement about bundles. A manifest is fetched from a
     * URL the platform does not control, and an unbounded array in it is an unbounded registry row;
     * the largest first-party plugin declares about two hundred.
     */
    files: z.array(assetPath).max(2000).default([])
});

export const pluginBackendSchema = z.object({
    /**
     * Where the plugin's service lives. Only ever called server-side. Omitted, it is the URL the plugin
     * was installed from — a backend that serves its own bundle has no other address (ADR 0233).
     */
    baseUrl: z.url().optional(),
    /** Platform events the service wants pushed to it over its authenticated WebSocket. */
    events: z.array(z.string().min(1).max(120)).default([]),
    /**
     * Actions that may be **queued and run late** — the desktop app's outbox (ADR 0042).
     *
     * A person writes a reply on a train and presses Send. There is no network, so nothing can be
     * sent; the question is whether the answer is "that failed" or "it will go when you are back".
     * Only the plugin can say, because only the plugin knows what its action does: sending a mail is
     * fine to do late and marking one read is not, and neither is derivable from the name.
     *
     * The rule for what belongs here is narrow on purpose. An action is deferrable when doing it an
     * hour later is the same act, and when nobody is waiting on its result. That excludes anything
     * that **reads** (the answer would be stale), anything whose result the caller branches on, and
     * anything carrying a **credential** — a secret sitting in a queue is a secret in one more place.
     *
     * Every id here is replayed with the `Idempotency-Key` it was queued with, which is what makes
     * "sent exactly once" true rather than hoped for.
     */
    deferrable: z.array(z.string().min(1).max(120)).default([])
});

/**
 * A workflow trigger this plugin can fire (ADR 0037 item 5).
 *
 * Declared here and delivered through `POST /api/plugin/triggers` — the platform matches it against
 * the subscriptions in `workflow_trigger` and starts the runs. A plugin never names a workflow: it
 * says what happened and to whom, and who is listening is the platform's business.
 */
export const pluginTriggerSchema = z.object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    /** Rendered as the trigger node's form: the filters a person narrows it with. */
    configSchema: jsonSchemaSchema.optional(),
    /**
     * JSON Schema for the payload the trigger fires with — which is what the node's **output ports**
     * are derived from, one per top-level property.
     *
     * Optional, and a trigger without one gets a single `payload` port carrying the whole object.
     * That is a usable fallback and a poor experience: a graph then needs a `transform` node to reach
     * `subject`, where a declared schema would have offered it as a wire. Declare it.
     */
    payloadSchema: jsonSchemaSchema.optional()
});

/**
 * A page of instructions for the agent: **how** to do one thing here (ADR 0057).
 *
 * Everything else in this manifest tells the platform what exists — a type, a trigger, a verb. This
 * tells the *assistant* how the parts go together, and it is the only field here addressed to a
 * reader rather than to a registry. It exists because the alternatives were both taken and both ran
 * out: procedural knowledge patched one sentence at a time into an operation's `description`, which
 * is attached to one operation, sent on every turn whether or not it is called, and cannot say
 * anything about the operation *after* it; and doc comments in this file, which are addressed to us.
 *
 * **A skill teaches and does not permit.** Nothing here reaches the gate: every call is still
 * classified by `OperationRegistry.riskOf`, still filtered by an agent step's scope, still checked
 * against the owner's permissions. A body that says "you may send mail" changes nothing — `mail.send`
 * is `humanOnly`, so there is no tool for it. Which is also why a body must not restate a class, a
 * permission or a limit: those are facts with one home each, and a second copy in prose is a copy
 * that will disagree.
 *
 * It is trusted exactly as far as the rest of the plugin: it arrives in the manifest, is validated
 * and stored at install, and changes only on an upgrade. What must never happen is a body assembled
 * from anything a *user* wrote — that would be an injection channel with a mail message on one end.
 */
export const pluginSkillSchema = z.object({
    /** Kebab-case, and namespaced with the plugin's id when it is registered. */
    id: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "A skill id is kebab-case, e.g. reply-to-a-mail"),
    /** What it is called in the transcript when the assistant reads it. */
    name: z.string().min(1).max(80),
    /**
     * **One line saying when to use it**, not what it contains. This is the only part every
     * conversation pays for: it is the index entry, and the index is in the system message.
     */
    description: z.string().min(1).max(300),
    /**
     * Markdown, capped at 8 KB — about two pages, which is a page of instructions and a worked
     * example. A skill that wants more is two skills, or a reference that should be an operation.
     */
    body: z.string().min(1).max(8192),
    /**
     * What this is about, used to **order and mark** the index — never to load the body. A skill that
     * loads itself is a longer system message with extra steps.
     */
    when: z
        .object({
            containerTypes: z.array(z.string().min(1).max(120)).max(20).default([]),
            operations: z.array(z.string().min(1).max(200)).max(20).default([])
        })
        .optional()
});

export type PluginSkill = z.infer<typeof pluginSkillSchema>;

/** As written, before the defaults are filled in — what a manifest or the platform's own list holds. */
export type PluginSkillInput = z.input<typeof pluginSkillSchema>;

export const pluginManifestSchema = z.object({
    /** Stable, reverse-DNS. The primary key of the registry — not the URL, which may move. */
    id: z
        .string()
        .min(3)
        .max(200)
        .regex(/^[a-z][a-z0-9]*(\.[a-z0-9-]+)+$/, "Plugin ids are reverse-DNS, e.g. dev.note.document"),
    /**
     * **Written by the build, never by an author** (ADR 0102): a digest of the files the build emitted
     * and of the manifest itself, so it moves exactly when something a client would load has moved.
     *
     * Optional because a manifest source does not carry one and a plugin built by somebody else may
     * not either. The registry stores a digest of the manifest in its place, which moves whenever an
     * entry's content hash does — so no installation has a version a person has to remember to bump.
     */
    version: z.string().min(1).max(60).optional(),
    name: z.string().min(1).max(200),
    description: z.string().max(2000).default(""),
    icon: z.string().max(120).default("puzzle"),
    frontend: pluginFrontendSchema.optional(),
    backend: pluginBackendSchema.optional(),
    containerTypes: z.array(containerTypeManifestSchema).default([]),
    /**
     * Container types the **platform** owns that this plugin draws (ADR 0052).
     *
     * `containerTypes` declares a type into existence — its containment, its secrets, its CRDT
     * schema. This declares nothing: it says "the view for that type is in my bundle". The two are
     * not the same claim, and conflating them is what kept the workflow canvas and the agent's chat
     * in the shell. Those two types are the platform's because the *server* creates and executes
     * them — a run is enqueued by a job, a chat's messages are written by a projection, and both
     * answer `GET /containers/:id/text` without a browser — none of which is a reason for the
     * **picture** of them to be built into the shell.
     *
     * A plugin may only name a type the platform itself provides. Claiming another plugin's is
     * refused at install: a type is drawn by whoever declared it.
     */
    renders: z.array(z.string().min(1).max(120)).default([]),
    triggers: z.array(pluginTriggerSchema).default([]),
    /**
     * Pages of instructions for the agent — see {@link pluginSkillSchema}.
     *
     * Twenty at most, and that is a ceiling rather than an allowance: a plugin has one subject, and a
     * manifest that declares thirty skills has written a manual where it should have written a page.
     */
    skills: z.array(pluginSkillSchema).max(20).default([]),
    /**
     * What this plugin needs from the platform beyond containers, blobs and search (ADR 0052).
     *
     * `api` is a list of path prefixes on the platform's own API that the plugin's frontend may call,
     * **as the signed-in user**. It exists for a plugin that draws a platform feature: the workflow
     * canvas has to read `/api/workflows/:id/catalogue` and start a run, and neither is a container
     * operation or a call to a service of its own.
     *
     * It is a grant and it is narrow on purpose. A frontend plugin already acts as the user and every
     * route it could reach goes through `requirePermission`, so this is not a privilege it
     * could not otherwise have — it is a *declaration*, so that what a bundle can reach is readable
     * in its manifest rather than discovered by watching the network tab. The shell refuses a request
     * outside the prefixes, and the token never crosses into plugin code either way.
     */
    platform: z
        .object({
            api: z.array(z.string().min(1).max(200)).default([]),
            /**
             * Channels on the platform's socket this plugin's frontend may send and listen on.
             *
             * `sync` is not one of them and never will be — a CRDT document is reached through
             * `ctx.document`, which is where the leases, the presence and the codec live. This is for
             * a channel that carries something *other* than a document: `agent` carries a turn as it
             * happens, which is the only way a transcript can be drawn while the model is still
             * writing it.
             *
             * The shell owns the socket and filters by this list in both directions. Every message is
             * authorised server-side per user exactly as it was when the shell sent it.
             */
            channels: z.array(z.string().min(1).max(60)).default([]),
            /**
             * Keys of the **signed-in user's platform preferences** this plugin may read and write.
             *
             * A last resort, and named one key at a time for that reason. A preference belongs in a
             * plugin's own `settings.userSchema` unless the **server** reads it — and two of the
             * agent's do: which folder new chats are filed in, and whether the assistant asks before
             * it changes anything. Those are read where a turn is created, so they are platform
             * settings, and the view that offers them has to be able to reach them.
             *
             * The shell answers from the copy it already holds, so a change made here and a change
             * made in the settings dialog are the same value, reactively, in both places.
             */
            preferences: z.array(z.string().min(1).max(80)).default([])
        })
        .optional(),
    /**
     * Rendered as this plugin's section of the settings dialog, in two groups.
     *
     * `schema` is the **installation's** — one set of values, written by an admin, applied to
     * everybody: which IMAP host this deployment trusts, how often to mirror. `userSchema` is
     * **each person's own**, and they are disjoint rather than an override chain: "the admin set it,
     * I changed it, the admin changed it again" is a merge rule nobody can predict from the screen,
     * and two labelled groups need no rule at all.
     *
     * A credential belongs in neither. `secrets` is per *container* (ADR 0010) because a credential
     * identifies an account, and an account is a container here.
     */
    settings: z.object({ schema: jsonSchemaSchema.optional(), userSchema: jsonSchemaSchema.optional() }).optional()
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

/**
 * The manifest **as an author writes it**: every field with a default is optional.
 *
 * `PluginManifest` is the parsed shape, where a default has already been applied and is therefore
 * required — right for anything reading a manifest, wrong for the hand-written `manifest.ts` in each
 * plugin, which would otherwise have to restate every default and would break the moment a new one is
 * added. Plugins declare against this.
 */
export type PluginManifestInput = z.input<typeof pluginManifestSchema>;

/** The same distinction for one container type, for a plugin that builds its list programmatically. */
export type ContainerTypeManifestInput = z.input<typeof containerTypeManifestSchema>;

// --- registry DTOs -------------------------------------------------------------------------------

export const pluginSchema = z.object({
    id: z.string(),
    /** Base URL the manifest was fetched from, without a trailing slash. */
    url: z.string(),
    version: z.string(),
    enabled: z.boolean(),
    manifest: pluginManifestSchema,
    /** Whether a service token has been issued. The token itself is shown once, at issue time. */
    hasServiceToken: z.boolean(),
    /**
     * Who signed the installed build (ADR 0233): the SHA-256 fingerprint of the key the installation is
     * pinned to, and when that build was signed. Null for an unsigned plugin, whose updates are not
     * checked. Optional on the wire because a server older than the field sends nothing.
     */
    publisher: z.object({ fingerprint: z.string(), signedAt: z.iso.datetime() }).nullable().optional(),
    /** Per-instance plugin settings, validated against `manifest.settings.schema` by the UI. */
    settings: z.record(z.string(), z.unknown()),
    /**
     * The *asking* user's own settings, from `manifest.settings.userSchema`. On this DTO rather than
     * on a route of its own because the settings dialog draws both groups from one row.
     */
    userSettings: z.record(z.string(), z.unknown()),
    installedAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
});

export type Plugin = z.infer<typeof pluginSchema>;

export const installPluginRequestSchema = z.object({
    /** Base URL. `<url>/plugin.json` must exist and validate. */
    url: z.url(),
    enabled: z.boolean().default(true)
});

export type InstallPluginRequest = z.infer<typeof installPluginRequestSchema>;

/** What a user may write about a plugin: their own settings, and nothing that belongs to everybody. */
export const updatePluginUserSettingsRequestSchema = z.object({
    settings: z.record(z.string(), z.unknown())
});

export type UpdatePluginUserSettingsRequest = z.infer<typeof updatePluginUserSettingsRequestSchema>;

export const updatePluginRequestSchema = z
    .object({
        enabled: z.boolean().optional(),
        settings: z.record(z.string(), z.unknown()).optional()
    })
    .refine((value) => Object.keys(value).length > 0, { message: "Nothing to update" });

export type UpdatePluginRequest = z.infer<typeof updatePluginRequestSchema>;

export const pluginServiceTokenSchema = z.object({
    pluginId: z.string(),
    /** Shown exactly once. Only its hash is stored. */
    token: z.string(),
    issuedAt: z.iso.datetime(),
    /**
     * When it lapses, or null for a token that never does (`PLUGIN_SERVICE_TOKEN_TTL_DAYS`). Returned
     * so that whoever is pasting this into a service's environment can see, at the one moment they
     * hold it, whether it is a credential with an end.
     */
    expiresAt: z.iso.datetime().nullable().default(null)
});

export type PluginServiceToken = z.infer<typeof pluginServiceTokenSchema>;

/**
 * What the client needs to load a plugin: the proxied URLs, already absolute for `import()`. The
 * client never composes these itself, so the proxy layout stays an implementation detail.
 */
export const pluginRuntimeSchema = z.object({
    id: z.string(),
    version: z.string(),
    name: z.string(),
    icon: z.string(),
    /** Proxied ESM entry, or null for a backend-only plugin. */
    entry: z.string().nullable(),
    css: z.array(z.string()),
    containerTypes: z.array(containerTypeManifestSchema),
    /** Platform types this plugin draws. See `pluginManifestSchema.renders`. */
    renders: z.array(z.string()).default([]),
    /** Platform API prefixes its frontend may call. See `pluginManifestSchema.platform`. */
    platformApi: z.array(z.string()).default([]),
    /** Socket channels its frontend may use. See `pluginManifestSchema.platform`. */
    platformChannels: z.array(z.string()).default([]),
    /** User-preference keys it may read and write. See `pluginManifestSchema.platform`. */
    platformPreferences: z.array(z.string()).default([]),
    /** Actions the desktop app may queue when there is no server. See `pluginBackendSchema`. */
    deferrable: z.array(z.string()).default([]),
    /** The installation's settings, set by an admin and the same for everybody. */
    settings: z.record(z.string(), z.unknown()),
    /** This user's own, from `plugin_user_setting`. Empty for one who has never changed them. */
    userSettings: z.record(z.string(), z.unknown()),
    /**
     * `manifest.settings.userSchema`, so the settings dialog can draw a member's own fields. The
     * instance schema is not here: only an admin may see or write those, and they read the full row.
     */
    userSchema: jsonSchemaSchema.optional()
});

export type PluginRuntime = z.infer<typeof pluginRuntimeSchema>;

/**
 * What one plugin's bundle is made of, for a cache that has to decide whether to look.
 *
 * The desktop app keeps every file of every plugin (ADR 0102), and the expensive part was never
 * fetching them — it was finding out whether it had to. Asking for the whole registry and testing a
 * thousand paths is the same question a thousand times, and its answer is almost always no.
 *
 * So the platform answers "what is each bundle now" and the app compares that with what it wrote down
 * (ADR 0102). `fingerprint` is the whole of it: it changes when — and only when — the list of files
 * changes, which for a content-hashed bundle is whenever a byte of it does. `files` is what to do
 * about a fingerprint that moved, and comes back only for the plugins asked about by name, because a
 * list of a thousand paths is exactly what asking for versions exists to avoid sending.
 */
export const pluginBundleSchema = z.object({
    id: z.string(),
    /**
     * The manifest's display name, so a copy that is fetching one can say *which* — "Table" rather
     * than `dev.note.table`. The id is what everything keys by; this is what a person reads.
     */
    name: z.string(),
    /** The manifest's own version. A label for a person; `fingerprint` is what a cache compares. */
    version: z.string(),
    /** Of the proxied paths below, in order. Opaque, and never parsed. */
    fingerprint: z.string(),
    /**
     * Whether the manifest named its files. A bundle built before builds declared them, or built by
     * somebody else, has only its entry here — so a copy of it can be complete and still not be all
     * of it, which is a thing to say rather than to round away.
     */
    declared: z.boolean(),
    /** Proxied paths, entry first. Present only for a plugin the request named. */
    files: z.array(z.string()).optional()
});

export type PluginBundle = z.infer<typeof pluginBundleSchema>;

/**
 * A content-hashed name: `-` then at least eight characters of a bundler hash before the extension.
 * Those may be cached forever, because the name changes when the bytes do.
 *
 * The alphabet is Rollup's, which is what Vite emits and therefore what every first-party plugin
 * ships — `index-CR2CvKS3.js`, base64url rather than hex. Matching only hex looked tidier and marked
 * every real plugin asset `no-cache`, which is the whole feature gone. The desktop app made that
 * mistake a second time, on its own: its copy recognised 11 of 1193 first-party files as immutable
 * and asked the server about the other 1182 on every load. Both sides read this one rule now.
 *
 * The second condition is what keeps `button-component.js` out: a hash of eight base64url characters
 * effectively always contains a digit or a capital, and an ordinary kebab-case filename never does.
 * The failure it guards against is the expensive one — a year of immutable caching on a name that can
 * change underneath it.
 */
export function isContentHashed(path: string): boolean {
    const match = /-([A-Za-z0-9_-]{8,})\.[a-z0-9]+$/.exec(path);
    return match !== null && /[0-9A-Z]/.test(match[1]!);
}

/** Every change to the set of installed plugins bumps this; the service worker keys its cache on it. */
export const pluginRegistryVersionSchema = z.number().int().nonnegative();

export const pluginChanges = ["installed", "upgraded", "removed", "enabled", "disabled", "configured"] as const;
export type PluginChange = (typeof pluginChanges)[number];

/**
 * Pushed on the `system` channel when the registry changes. The shell reloads the affected plugin's
 * container instances and the service worker drops its asset cache — a plugin upgrade swaps content
 * hashes, so anything still cached under the old registry version is dead weight.
 */
export const pluginChangedSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("pluginChanged"),
    pluginId: z.string(),
    change: z.enum(pluginChanges),
    registryVersion: pluginRegistryVersionSchema
});

export type PluginChanged = z.infer<typeof pluginChangedSchema>;

/**
 * A plugin service's WebSocket handshake. Services authenticate with their scoped token rather
 * than a user's access token, and receive only the events their manifest declares, filtered to the
 * container types they own — they are not a user and have no ACL of their own.
 */
export const serviceHelloSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("serviceHello"),
    serviceToken: z.string().min(16),
    clientId: z.string().min(8).max(64)
});

export const serviceWelcomeSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("serviceWelcome"),
    pluginId: z.string(),
    containerTypes: z.array(z.string()),
    serverTime: z.iso.datetime(),
    /**
     * Where the change feed stands, settled (ADR 0135 §6), as a person's `welcome` says it: every
     * change past it is either pushed to this socket live or is younger than the settle window. The
     * service's `pong` repeats it. A service whose socket was closed asks `serviceCatchUp` from the
     * last one it heard (2026-12-14). Optional: an older server sends none, and its services
     * reconcile in `onReady` as they always did.
     */
    position: z.number().int().nonnegative().optional()
});

/**
 * **What did I miss**, from a plugin service that is back on a new socket (2026-12-14): the
 * `containerChanged` frames it would have been pushed since `since`, a position a `serviceWelcome` or
 * `pong` told its previous socket. Answered once per socket, with one {@link serviceChangesSchema}.
 *
 * `ageMs` is how long ago that position was told, on the service's own clock — a duration, because
 * the two clocks need not agree. A row made since then (with the settle window's margin) is replayed
 * as `created` rather than `updated`, which a row alone cannot say.
 */
export const serviceCatchUpSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("serviceCatchUp"),
    since: z.number().int().nonnegative(),
    ageMs: z.number().int().nonnegative()
});

/**
 * The answer to {@link serviceCatchUpSchema}: one `containerChanged` per container of the service's
 * types (the same rule as its live frames) changed past `since`, oldest change first. A row's latest
 * state decides its kind — `deleted` in the trash, `created` if it is young enough, `updated` for
 * anything else — so a move or a restore is an `updated`, and a container destroyed outright is not
 * here (nor is it pushed live: it has no row to say whose type it was). At-least-once: a change the
 * old socket was pushed may be here again. `truncated` says there were more than one answer carries;
 * those are left to the service's `onReady` reconcile.
 */
export const serviceChangesSchema = z.object({
    channel: z.literal("system"),
    type: z.literal("serviceChanges"),
    changes: z.array(containerChangedSchema.pick({ containerId: true, parentId: true, change: true })),
    truncated: z.boolean()
});

export type ServiceHello = z.infer<typeof serviceHelloSchema>;
export type ServiceWelcome = z.infer<typeof serviceWelcomeSchema>;
export type ServiceCatchUp = z.infer<typeof serviceCatchUpSchema>;
export type ServiceChanges = z.infer<typeof serviceChangesSchema>;

/**
 * What a service token resolves to — `GET /api/plugins/me`. A service checks this at boot so a token
 * pasted into the wrong deployment fails once, loudly, instead of as scattered 403s hours later.
 */
export const pluginIdentitySchema = z.object({
    pluginId: z.string(),
    /** The container types the token is scoped to; the platform refuses everything else. */
    containerTypes: z.array(z.string())
});

export type PluginIdentity = z.infer<typeof pluginIdentitySchema>;

// --- calling a plugin service (ADR 0010) ----------------------------------------------------------

/**
 * An action a plugin's **frontend** asks its **service** to perform: send this mail, refresh this
 * folder, post this message.
 *
 * It goes through the platform (`POST /api/plugins/:pluginId/rpc`) rather than over the wire directly,
 * for two reasons that are both non-negotiable. The browser is held to `connect-src 'self'`, so
 * it could not reach the service's origin if it wanted to; and the permission question — may *this
 * user* act on *that container* — is answered by `requirePermission` like every other one, in the
 * guard, before anything is forwarded.
 */
export const pluginRpcRequestSchema = z.object({
    /** The container the action is about. Always present: it is what the ACL check is *on*. */
    containerId: idSchema,
    /** Plugin-defined. The platform routes it and does not know what it means. */
    action: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[a-z][a-zA-Z0-9.]*$/, "Actions look like `send` or `folder.refresh`"),
    payload: z.unknown().optional(),
    /**
     * A **stricter** check than the action's own, when the caller wants one. Omitted is the ordinary
     * case and means "what the manifest says this action costs" — `edit` for an action no manifest
     * declares, which is the safe answer for something nobody has classified.
     *
     * It is only ever a floor raised, never lowered: the platform takes the stricter of this and the
     * declaration, so a frontend cannot buy a cheap check for an expensive action.
     *
     * **It used to default to `edit`**, and that default silently outranked every declaration in every
     * manifest, because no plugin frontend in the repo passes this field. The symptom was a mirror
     * shared read-only (ADR 0112): the wiki page view calls its service to fetch the page somebody has
     * just opened, that call arrived asking for `edit`, and the reader — who may read the page, and
     * whose fetch only ever copies the wiki into it — was refused. `refresh` on a shared chat channel
     * was the same bug waiting to be found.
     */
    permission: z.enum(permissionLevels).optional()
});

export type PluginRpcRequest = z.infer<typeof pluginRpcRequestSchema>;

/**
 * What the platform forwards to `<backend.baseUrl>/rpc`, and what the service answers.
 *
 * The envelope names the user because the service frequently needs to know *whose* account it is
 * acting on, and the platform has just established it; a service must never take that from the
 * payload, which is why it is not in one.
 */
export const pluginRpcEnvelopeSchema = pluginRpcRequestSchema.extend({
    userId: idSchema,
    /** Resolved by the platform, so the service does not have to ask for what it was just told. */
    containerType: z.string()
});

export type PluginRpcEnvelope = z.infer<typeof pluginRpcEnvelopeSchema>;

export const pluginRpcResponseSchema = z.object({
    /** Whatever the action produced. Opaque to the platform. */
    result: z.unknown().optional()
});

export type PluginRpcResponse = z.infer<typeof pluginRpcResponseSchema>;
