import type { PluginManifestInput } from "@note/protocol";

/**
 * Mail (`Note.md` §7.6, D11), as four container types and a backend service.
 *
 * **An account is something a user adds**, more than once: a work mailbox and a private one are two
 * containers, configured separately, sitting wherever their owner put them. That is why the account
 * type carries a `configSchema` and why `password` is named in `secrets` — the platform strips it out
 * of the configuration, encrypts it, and hands it to this plugin's service and to nothing else
 * (ADR 0010).
 *
 * **A message's body is markdown**, declared as `document@1`. The platform knows how to read and
 * write that one layout, so a mirrored mail is searchable, readable by the agent and embeddable in a
 * document the moment it arrives, with no code in the platform knowing that mail exists.
 *
 * Only the account is offered in a "New…" menu. Folders, threads and messages have real places in the
 * tree — they are checked like anything else — but they arrive by mirroring, and asking a person to
 * create one by hand would be asking them to invent a mail that does not exist.
 */
export const manifest = {
    id: "dev.note.mail",
    version: "0.1.0",
    name: "Mail",
    description: "IMAP and SMTP accounts, mirrored into the tree as folders, threads and messages.",
    icon: "mail",
    backend: {
        // Overridden at build time by MAIL_SERVICE_URL; this is where `npm run dev` puts it.
        baseUrl: process.env.MAIL_SERVICE_URL ?? "http://127.0.0.1:4311",
        // The service reconciles on connect and then follows the tree: a folder deleted here should
        // stop being polled, and an account reconfigured should be reconnected.
        events: ["container.changed"]
    },
    triggers: [
        {
            id: "mail.received",
            name: "Mail received",
            configSchema: {
                type: "object",
                properties: {
                    from: { type: "string", title: "From contains" },
                    subject: { type: "string", title: "Subject contains" }
                }
            }
        }
    ],
    containerTypes: [
        {
            type: "mail-account",
            name: "Mail account",
            icon: "mail",
            creatableIn: ["directory"],
            contains: ["mail-folder"],
            structural: true,
            referencable: true,
            // An account is a live connection to somebody else's server. A second copy of the row
            // would be a second client polling the same mailbox.
            copyable: false,
            requiresConfiguration: true,
            configSchema: {
                type: "object",
                required: ["host", "username", "password", "address"],
                properties: {
                    address: {
                        type: "string",
                        title: "Email address",
                        description: "What appears in the From line of anything you send."
                    },
                    host: { type: "string", title: "IMAP host" },
                    port: { type: "integer", title: "IMAP port", default: 993 },
                    secure: { type: "boolean", title: "IMAP over TLS", default: true },
                    username: { type: "string", title: "Username" },
                    password: { type: "string", title: "Password" },
                    smtpHost: { type: "string", title: "SMTP host" },
                    smtpPort: { type: "integer", title: "SMTP port", default: 587 },
                    smtpSecure: { type: "boolean", title: "SMTP over TLS", default: false },
                    /**
                     * The mirror's depth. Not "sync everything": the risk register's line about bulk
                     * loading melting the upstream server is the reason this exists and has a modest
                     * default (§7.7's "never a sync-all path", which applies to mail just as much).
                     */
                    recent: {
                        type: "integer",
                        title: "Messages to mirror per folder",
                        description: "The most recent this many, per folder. Older mail stays on the server.",
                        default: 50
                    },
                    /**
                     * Where invitations from this account are filed.
                     *
                     * On the **account** rather than on the plugin, and rather than on the person: a
                     * plugin setting would be one calendar for the whole installation, and a user
                     * setting would be one for a work account and a personal one alike. The account
                     * is the thing that has a calendar.
                     *
                     * `x-note-container` is what makes it a picker instead of a box asking for a
                     * uuid. It names a type another plugin owns, which is a *reference* and needs no
                     * reciprocity — unlike containment, where two manifests must name each other.
                     * With no calendar plugin installed the picker simply has nothing to offer, and
                     * an unset value means invitations are filed nowhere.
                     */
                    calendarId: {
                        type: "string",
                        title: "File invitations in",
                        description: "A calendar to add invitations to. Leave empty to file them nowhere.",
                        "x-note-container": { type: "calendar" }
                    }
                }
            },
            secrets: ["password"]
        },
        {
            type: "mail-folder",
            name: "Mail folder",
            icon: "folder",
            // Real containment — a folder belongs to an account or to another folder — with `offered`
            // off, because folders arrive from the server rather than from a menu.
            creatableIn: ["mail-account", "mail-folder"],
            // A folder holds **mail**, and only some of that mail is a conversation: a message nobody
            // has replied to sits here as itself and is wrapped in a thread the day somebody does
            // (`mirror.ts`). Both are named here because this list is enforced — the platform refused
            // the move that promotes a mail out of its thread until it was, which is the check doing
            // exactly what it is for.
            contains: ["mail-folder", "mail-thread", "mail-message"],
            offered: false,
            // Not structural: opening a folder shows its messages (§7.6). It has children *and* a view.
            structural: false,
            referencable: true,
            copyable: false
        },
        {
            type: "mail-thread",
            name: "Mail thread",
            icon: "messages-square",
            creatableIn: ["mail-folder"],
            contains: ["mail-message"],
            offered: false,
            referencable: true,
            copyable: false
        },
        {
            type: "mail-message",
            name: "Mail message",
            icon: "mail",
            creatableIn: ["mail-thread", "mail-folder"],
            // Attachments, as File containers flagged unsafe (§7.6).
            contains: ["file"],
            offered: false,
            referencable: true,
            // A mail is a record of something that was sent. Duplicating it duplicates nothing real.
            copyable: false,
            crdt: { schema: "document@1" }
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;
