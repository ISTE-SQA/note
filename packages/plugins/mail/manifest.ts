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
        events: ["container.changed"],
        /**
         * Sending is the one thing here worth doing late (ADR 0043). A reply written on a train and
         * sent when the train arrives is the same reply; the `Date` it carries is when it went, which
         * is SMTP's semantics rather than ours, and the outbox shows when it was written.
         *
         * Everything else the service does is deliberately absent. `read` and `refresh` would answer
         * with what was true an hour ago; marking a mail read is a push the product does not make on
         * anybody's behalf (ADR 0035); and configuring an account carries a password, which must not
         * sit in a queue.
         */
        deferrable: ["send", "sendInvitation"]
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
            },
            /**
             * What the trigger fires with, which is what a workflow node's **output ports** are (ADR
             * 0037). Every property here becomes a wire the graph can draw from.
             *
             * `text` is the body as the platform projects it, not the raw MIME: a graph that hands it
             * to a model must not be handing it quoted-printable. `container` is the message, so a
             * graph that wants the thread reads its parent — which is a `read` node away and does not
             * need a second field here.
             */
            payloadSchema: {
                type: "object",
                properties: {
                    container: { type: "string", description: "The message that arrived." },
                    from: { type: "string", description: "The sender's address." },
                    fromName: { type: "string", description: "The sender's display name, if there was one." },
                    to: { type: "string", description: "The addresses it was sent to, comma-separated." },
                    subject: { type: "string" },
                    text: { type: "string", description: "The body as plain text." },
                    receivedAt: { type: "string", description: "An ISO instant." },
                    folder: { type: "string", description: "The folder it landed in." },
                    hasAttachments: { type: "boolean" }
                }
            }
        }
    ],
    containerTypes: [
        {
            type: "mail-account",
            // Its text is the folder list — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "Mail account",
            icon: "mail",
            creatableIn: ["directory"],
            contains: ["mail-folder"],
            // Not structural any more: an account *is* the mail client — the rail of folders, the list
            // and the mail beside it — and a place the shell refuses to open is a place nobody can use
            // as one. Its folders are still in the tree and still open there, which is the same trade
            // the RocketChat server made (§7.7) for the same reason.
            structural: false,
            referencable: true,
            /**
             * Opening anything beneath an account opens the **client**, not the mail on its own
             * (ADR 0087).
             *
             * A mirrored mail has a container of its own and is findable and embeddable by it, which
             * is right — and opening one used to put a message on screen with no folder around it,
             * no conversation above it and nothing to reply with. Declared here and on nothing
             * below it: where two capturing claims nest the outermost wins, and a folder is a place
             * in a mailbox rather than a smaller one.
             *
             * It does not narrow what search covers. Opening a folder and pressing `Ctrl+F` in it
             * still searches that folder, which is the point of the panel being per container.
             */
            openCapture: true,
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
                    /**
                     * Whether this account's whole past belongs here (ADR 0070).
                     *
                     * **On by default**, which is the one place mail departs from "nothing
                     * bulk-loads" (§7.6). The distinction that makes it safe is between the *poll*
                     * and the *import*: the poll still takes a window of what is new and no more,
                     * while the import is a separate walk backwards from what is already here, a page
                     * of twenty-five every two seconds, resumable from a cursor on each folder and
                     * stoppable from the account's own menu. A mailbox arrives over hours and the
                     * server never sees a burst it would be right to throttle.
                     *
                     * Off leaves the mirror exactly as it was: the most recent `recent` per folder,
                     * and everything older reachable through upstream search (ADR 0062).
                     */
                    importHistory: {
                        type: "boolean",
                        title: "Import the whole history",
                        description:
                            "Fetches every mail this account has, oldest-ward, a page at a time in " +
                            "the background. Off keeps only the recent window above.",
                        default: true
                    },
                    calendarId: {
                        type: "string",
                        title: "File invitations in",
                        description: "A calendar to add invitations to. Leave empty to file them nowhere.",
                        "x-note-container": { type: "calendar" }
                    }
                }
            },
            secrets: ["password"],
            /**
             * The account's own actions (ADR 0070).
             *
             * Both are about the history import, and they are here rather than on a folder because
             * "import my mail" is not a question about `INBOX`: the walk covers every mailbox the
             * account has, and stopping it stops the account's job.
             */
            actions: [
                {
                    id: "importHistory",
                    /**
                     * Reads the account back to its first mail. Always asks, in either mode: it is a
                     * sustained load on somebody else's server, and the sentence to ask with is here.
                     */
                    risk: "confirm",
                    name: "Import the whole history",
                    icon: "history",
                    description: "Fetches every mail this account has, oldest-ward, a page at a time.",
                    confirm:
                        "This reads every mail in every folder from the server, twenty-five every " +
                        "couple of seconds. A large mailbox takes hours; it runs in the background " +
                        "and you can stop it."
                },
                {
                    id: "stopImport",
                    /**
                     * Only ever does less than is already happening, so it is safe by construction.
                     * `permission: "view"` says who may ask for it, which is a different question.
                     */
                    risk: "write",
                    name: "Stop importing",
                    icon: "circle-stop",
                    description: "Ends the import after the page in flight. What is here stays here.",
                    permission: "view"
                }
            ],
            /**
             * The mail half of the platform's contacts (§7.9). Both are declared here, on the
             * account, because that is what a mailbox *is* to the rest of the product: the people it
             * has corresponded with, and the way to reach one of them.
             */
            capabilities: [
                {
                    name: "contacts.search",
                    /** Reads what this account has already mirrored. Contacts nobody. */
                    risk: "read",
                    description:
                        "People this account has corresponded with, from what has been mirrored. " +
                        "An empty query answers with the most recently seen.",
                    argsSchema: {
                        type: "object",
                        properties: {
                            query: { type: "string" },
                            limit: { type: "number" }
                        }
                    }
                },
                {
                    name: "contacts.sendInvitation",
                    description:
                        "Mails an invitation as iMIP: the appointment in words with METHOD:REQUEST " +
                        "iCalendar beside it, sent through this account.",
                    // Sending is a person's act (§8): the agent may draft a mail and may write a
                    // guest list, and must never put either in front of anybody.
                    humanOnly: true,
                    argsSchema: {
                        type: "object",
                        properties: {
                            containerId: { type: "string" },
                            to: { type: "object" },
                            invitation: { type: "object" }
                        },
                        required: ["to", "invitation"]
                    }
                }
            ]
        },
        {
            type: "mail-folder",
            // Its text is the subject line of every conversation in it — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "Mail folder",
            icon: "folder",
            // Real containment — a folder belongs to an account or to another folder — with `offered`
            // off, because folders arrive from the server rather than from a menu.
            creatableIn: ["mail-account", "mail-folder"],
            // A folder holds **mail**, and only some of that mail is a conversation: a message nobody
            // has replied to sits here as itself and is wrapped in a thread the day somebody does
            // (`mirror.ts`). Both are named here because this list is enforced — the platform refused
            // the move that promotes a mail out of its thread until it was, which is the check doing
            // exactly what it is for. A `mail-draft` is a mail that has not gone yet, and a new one
            // written to somebody who is not already in a conversation belongs directly in a folder.
            //
            // And a **link**, which is how a folder holds mail that is filed elsewhere (ADR 0027): the
            // reply you sent lives in the conversation it answers, and `Sent` says so by pointing at
            // it rather than by keeping a second copy that drifts.
            // No `mail-message`: a mail is a conversation from the first one (ADR 0090), so what a
            // folder holds is conversations, the drafts written straight into it, and links.
            contains: ["mail-folder", "mail-thread", "mail-draft", "link"],
            offered: false,
            // Not structural: opening a folder shows its messages (§7.6). It has children *and* a view.
            structural: false,
            referencable: true,
            copyable: false
        },
        {
            type: "mail-thread",
            // Its text is every message in the conversation — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "Mail thread",
            icon: "messages-square",
            creatableIn: ["mail-folder"],
            contains: ["mail-message", "mail-draft"],
            offered: false,
            referencable: true,
            copyable: false
        },
        {
            type: "mail-message",
            name: "Mail message",
            icon: "mail",
            // A conversation and nothing else (ADR 0090). A message's parent *is* the conversation
            // holding it, which is what lets a folder's list resolve one without a request, and what
            // makes a reference somebody files keep working as the exchange grows.
            creatableIn: ["mail-thread"],
            // Attachments, as File containers flagged unsafe (§7.6).
            contains: ["file"],
            offered: false,
            referencable: true,
            // A mail is a record of something that was sent. Duplicating it duplicates nothing real.
            copyable: false,
            crdt: { schema: "document@1" }
        },
        {
            /**
             * A mail that has not been sent yet (§7.6).
             *
             * A draft is a container for the same reason a message is: it has a body that is markdown,
             * it belongs somewhere in the tree, and it has to survive the tab it was written in. What
             * it buys beyond that is the thing drafts never had — a reply can **embed a container**,
             * because the composer is the document editor over this container's own document, and an
             * embed needs an id to point at and a place for its rendered copy to be stored.
             *
             * **`offered`, which is how the agent reaches it.** §8's limit is that the agent may draft
             * mail and may never send it, and this is the whole of the first half: `create_container`
             * offers every type that is offered and not configured, so the agent can write a reply
             * into a conversation and leave it there. The second half is enforced by absence — there
             * is no send tool, no send capability, and the only path to SMTP is a button a person
             * presses.
             */
            type: "mail-draft",
            name: "Draft",
            icon: "pencil-line",
            creatableIn: ["mail-thread", "mail-folder"],
            // Attachments: what a forward carries, and what an embedded container is rendered into on
            // the way out. A table because a reply can make one (`/table`), the same way a page can —
            // it lives in the draft until the draft is sent as a picture of itself.
            contains: ["file", "table"],
            offered: true,
            referencable: true,
            // A copy of an unsent mail is a second unsent mail, which is a way to send something twice.
            copyable: false,
            crdt: { schema: "document@1" },
            /*
             * **Recipients are part of drafting**, which is the half of §8 this type exists for.
             *
             * They were left out until 2026-08-24 and the omission looked like a limit rather than a
             * gap: asked to write to bob@example.com, a real model spent eight tool calls looking for
             * a door — reading another draft, searching mail-drafts for the string "To:" — and then
             * wrote `To: bob@example.com` as the *first line of the body*. That draft opens in the
             * composer with an empty To field and a message that begins by naming its own addressee.
             *
             * Nothing about the hard limit changes. `to` and `cc` are `container.config`, the same
             * fields the composer writes when a person types in them; SMTP is reached by `send`,
             * which is `never` in every mode, and the person who presses it sees the addresses first.
             * There is no `bcc` because there is no `bcc` anywhere in this plugin — not in
             * `DraftFields`, not in the composer, not in what `send` puts on the wire.
             */
            agentSchema: {
                create: {
                    type: "object",
                    required: ["title"],
                    properties: {
                        title: { type: "string", description: "The subject line." },
                        to: {
                            type: "array",
                            items: { type: "string" },
                            description: "Who it is addressed to, as e-mail addresses. Nothing is sent."
                        },
                        cc: { type: "array", items: { type: "string" }, description: "Copied, as e-mail addresses." },
                        content: {
                            type: "string",
                            description:
                                "The body, as markdown — the message itself, without To or Subject " +
                                "lines. Reference another container with !embed[<containerId>] on a " +
                                "line of its own; it is rendered and attached when a person sends this."
                        }
                    }
                },
                edit: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        to: { type: "array", items: { type: "string" } },
                        cc: { type: "array", items: { type: "string" } },
                        content: { type: "string", description: "Replacement body." },
                        append: { type: "string", description: "Markdown added to the end." }
                    }
                }
            }
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;
