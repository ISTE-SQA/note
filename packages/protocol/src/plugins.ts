import { z } from "zod";

/**
 * The plugin manifest (Note.md §2.3) and the registry DTOs around it.
 *
 * A plugin is identified by a **URL**. Installing it fetches `<url>/plugin.json`, validates it with
 * {@link pluginManifestSchema} and stores the result; from then on the platform serves the plugin's
 * assets from its own origin through `/api/plugins/:pluginId/assets/*`. Nothing in the browser ever
 * talks to the plugin's origin directly — that is what keeps `connect-src 'self'` (D4) truthful.
 */

/** A JSON Schema document. The platform never interprets these; the settings dialog renders them. */
export const jsonSchemaSchema = z.record(z.string(), z.unknown());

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

export const capabilityDeclarationSchema = z.object({
    /** Dotted, globally unique: `calendar.createEvent`. Requested by name through the platform (§2.5). */
    name: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/, "Capability names look like `calendar.createEvent`"),
    description: z.string().max(2000).optional(),
    /** JSON Schema for `invoke`'s argument. Advisory: the provider validates, the platform routes. */
    argsSchema: jsonSchemaSchema.optional()
});

export type CapabilityDeclaration = z.infer<typeof capabilityDeclarationSchema>;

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
    /** Types that need a configuration step before the container exists (mail account, wiki URL). */
    requiresConfiguration: z.boolean().default(false),
    /**
     * A type that is **pure structure**: it holds other containers and has nothing of its own to
     * show. A directory is the obvious one, and a mail account or a wiki mirror is the same shape —
     * a place in the tree whose whole content is what is under it.
     *
     * The shell reads this as "there is no view to open": clicking such a row in the sidebar expands
     * it instead of putting it in a tab, and `render` is never asked for `full`. It may still be
     * asked for `embed`, because an embed is a listing inside somebody else's document rather than a
     * place you navigate to — a structural type that has nothing to say there simply omits `render`.
     *
     * It is declared here, in the manifest, rather than hard-coded against `"directory"`, because
     * the tree is open to plugins: a type that exists only to contain is a shape the platform has to
     * understand from anyone, not a property of the one type that shipped with it.
     */
    structural: z.boolean().default(false),
    /** Identifies the CRDT layout, e.g. `document@1`. The platform stores bytes; the plugin reads them. */
    crdt: z.object({ schema: z.string().min(1).max(120) }).optional(),
    /** JSON Schemas the AI agent uses to create and edit containers of this type (§5.4). */
    agentSchema: z
        .object({
            create: jsonSchemaSchema.optional(),
            edit: jsonSchemaSchema.optional()
        })
        .optional(),
    capabilities: z.array(capabilityDeclarationSchema).default([])
});

export type ContainerTypeManifest = z.infer<typeof containerTypeManifestSchema>;

export const pluginFrontendSchema = z.object({
    /** ESM entry, content-hashed by the plugin's own build. */
    entry: assetPath,
    css: z.array(assetPath).default([]),
    /** Paths eligible for immutable caching in the service worker. */
    assets: z.array(assetGlob).default([])
});

export const pluginBackendSchema = z.object({
    /** Where the plugin's service lives. Only ever called server-side (D9). */
    baseUrl: z.url(),
    /** Platform events the service wants pushed to it over its authenticated WebSocket. */
    events: z.array(z.string().min(1).max(120)).default([])
});

export const pluginTriggerSchema = z.object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    configSchema: jsonSchemaSchema.optional()
});

export const pluginManifestSchema = z.object({
    /** Stable, reverse-DNS. The primary key of the registry — not the URL, which may move. */
    id: z
        .string()
        .min(3)
        .max(200)
        .regex(/^[a-z][a-z0-9]*(\.[a-z0-9-]+)+$/, "Plugin ids are reverse-DNS, e.g. dev.note.document"),
    version: z.string().min(1).max(60),
    name: z.string().min(1).max(200),
    description: z.string().max(2000).default(""),
    icon: z.string().max(120).default("puzzle"),
    frontend: pluginFrontendSchema.optional(),
    backend: pluginBackendSchema.optional(),
    containerTypes: z.array(containerTypeManifestSchema).default([]),
    triggers: z.array(pluginTriggerSchema).default([]),
    /** Rendered as this plugin's section of the settings dialog (§6.4). */
    settings: z.object({ schema: jsonSchemaSchema }).optional()
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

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
    /** Per-instance plugin settings, validated against `manifest.settings.schema` by the UI. */
    settings: z.record(z.string(), z.unknown()),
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
    issuedAt: z.iso.datetime()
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
    settings: z.record(z.string(), z.unknown())
});

export type PluginRuntime = z.infer<typeof pluginRuntimeSchema>;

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
 * A plugin service's WebSocket handshake (D9). Services authenticate with their scoped token rather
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
    serverTime: z.iso.datetime()
});

export type ServiceHello = z.infer<typeof serviceHelloSchema>;
export type ServiceWelcome = z.infer<typeof serviceWelcomeSchema>;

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
