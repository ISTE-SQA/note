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
         * Sending is the one thing here worth doing late (ADR 0042). A reply written on a train and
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
    /**
     * How a mailbox is actually used (ADR 0057).
     *
     * All of this was already written down in this file, in the doc comments — that a mail is a
     * conversation from the first one, that a draft is where recipients live, that `text` is the
     * projection and not the MIME — and every word of it was addressed to us. The measurement in
     * `mail-draft` below is what a model does without it: eight tool calls looking for a door, and
     * then `To: bob@example.com` written as the first line of the body.
     *
     * Two pages, because they are two jobs. Writing one mail is a thing somebody asks for in a
     * conversation; acting on mail as it arrives is a graph, and its worked example is the one place
     * this trigger's ports are shown assembled.
     */
    skills: [
        {
            id: "write-a-reply",
            name: "Write a reply",
            description: "Drafting a reply or a new mail: where the draft goes, and where the recipients go.",
            when: { containerTypes: ["mail-account", "mail-folder", "mail-thread", "mail-message", "mail-draft"] },
            body: `# Drafting a mail

You write drafts. Nothing here sends anything, and there is no tool that does — a person presses
Send, and they see the addresses before they do.

## Where a draft goes

A mail is a **conversation from the first one**. Every message lives in a \`mail-thread\`, and a thread
lives in a \`mail-folder\`.

- **Replying** — create the \`mail-draft\` inside the \`mail-thread\` you are replying to. That is what
  makes it a reply: it is in the exchange, next to what it answers.
- **A new mail to somebody you have no conversation with** — create it in the account's **drafts
  folder**, which is where the New message button puts one too. Never in the inbox, and never in
  \`Sent\`: a draft there sits among received or sent mail looking like one of them. The server names
  the folder — \`Drafts\`, \`Entwürfe\`, \`INBOX.Drafts\` — so do not go by the name: \`read_container\`
  on the \`mail-account\` lists its folders and marks that one \`(drafts)\`. If the account has none,
  say so rather than picking another folder.

A reply filed in its thread shows up in the drafts folder by itself; do not make a second one there.

## What goes in which field

\`\`\`json
{
    "parentId": "<the thread, or the folder>",
    "type": "mail-draft",
    "title": "Re: the budget",
    "fields": {
        "to": ["bob@example.org"],
        "cc": [],
        "content": "Bob,\\n\\nThursday works.\\n\\nBest,"
    }
}
\`\`\`

\`title\` **is** the subject line. \`to\` and \`cc\` are lists of bare addresses. \`content\` is the body
and nothing else: no \`To:\` line, no \`Subject:\` line, no quoted original unless the user asked for
one. Writing an address into the body leaves the composer's To field empty and the message beginning
by naming its own addressee.

To attach or point at something in the tree, put \`!embed[<container-id>]\` on a line of its own in
\`content\`. It is rendered and attached when the person sends.

## Finding what you are replying to

\`search_containers\` with \`type: ["mail-message", "mail-thread"]\`. Only what has been mirrored is in
the index — the recent part of the mailbox, not all of it — so if it is not there, \`search_upstream\`
on the **account** container asks the server itself, and \`mirror_upstream\` brings one result here so
you can read it.

\`read_container\` on a message gives you the body as text, already decoded. Do not try to parse a raw
message; there isn't one to parse.

Looking for an address you half know: \`invoke_capability\` with \`contacts.search\` on the
\`mail-account\` container. It reads who this account has corresponded with, and contacts nobody.

## Finishing

Say where the draft is and that it is not sent. That is the whole of your part.`
        },
        {
            id: "when-a-mail-arrives",
            name: "When a mail arrives",
            description:
                "Building a workflow that runs on incoming mail — what the trigger hands you, and what it does not.",
            when: { containerTypes: ["mail-account", "mail-folder"], operations: ["write_workflow"] },
            body: `# A workflow that runs on incoming mail

Read \`note.core/build-a-workflow\` first if you have not: this is only what is particular to mail.

The trigger is \`trigger:mail.received\`. Narrow it in \`config\` — \`from\` and \`subject\` both match on
**substring**, case-insensitively, and a blank one matches everything.

Its output ports are the payload it fires with, and they are the small fields: \`container\` (the
message itself), \`from\`, \`fromName\`, \`to\`, \`subject\`, \`text\`, \`receivedAt\`, \`folder\`,
\`hasAttachments\`.

\`text\` is the body, already projected to plain text — wire it straight into an \`analyze\` step. Use
\`container\` when you need the message as a container: to read its thread (a \`read\` step on its
parent), to notify *about* it, or to file something beside it.

A worked one — "when the supervisor writes, summarise it and tell me":

\`\`\`json
{
    "containerId": "<the workflow>",
    "steps": [
        {
            "id": "arrived",
            "step": "trigger:mail.received",
            "config": { "from": "supervisor@example.org" }
        },
        {
            "id": "summarise",
            "step": "analyze",
            "config": {
                "prompt": "Summarise this mail in two sentences.",
                "schema": { "type": "object", "properties": { "summary": { "type": "string" } } }
            }
        },
        { "id": "tell-me", "step": "notify" }
    ],
    "wires": [
        { "from": "arrived", "fromPort": "text", "to": "summarise", "toPort": "text" },
        { "from": "arrived", "fromPort": "subject", "to": "tell-me", "toPort": "title" },
        { "from": "summarise", "fromPort": "summary", "to": "tell-me", "toPort": "body" },
        { "from": "arrived", "fromPort": "container", "to": "tell-me", "toPort": "container" }
    ]
}
\`\`\`

**A graph cannot answer a mail.** It can draft one — \`operate:create_container\` with type
\`mail-draft\` in the thread — and the person still presses Send. A step that tried to send would not
run: there is no such operation, in a graph or anywhere else.`
        }
    ],
    containerTypes: [
        {
            type: "mail-account",
            // Shared from another app: a new message in this account's drafts, the files attached,
            // which the person addresses and sends. Never sent from here (CLAUDE.md §4.5).
            share: { accepts: ["text", "files"], label: "New message" },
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
             * (ADR 0028).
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
                    /**
                     * The name beside that address. Optional, because there is a right answer without
                     * it — the person sending, from their profile — and a bare address is what every
                     * mail went out as before: "you@x <you@x>" in the recipient's list. Here for the
                     * cases the profile gets wrong: a shared mailbox, a team address, a work name.
                     */
                    name: {
                        type: "string",
                        title: "Your name",
                        description:
                            "Shown beside the address in the From line. Leave empty to use the name in your profile."
                    },
                    host: { type: "string", title: "IMAP host" },
                    port: { type: "integer", title: "IMAP port", default: 993 },
                    secure: { type: "boolean", title: "IMAP over TLS", default: true },
                    username: { type: "string", title: "Username" },
                    password: { type: "string", title: "Password" },
                    smtpHost: { type: "string", title: "SMTP host" },
                    smtpPort: {
                        type: "integer",
                        title: "SMTP port",
                        description: "587 for STARTTLS, 465 for TLS from the first byte.",
                        default: 587
                    },
                    /**
                     * Named for what it decides rather than for what it sounds like.
                     *
                     * "SMTP over TLS" is a question about whether the connection is encrypted, and the
                     * answer everyone wants to give is yes — but both settings are encrypted, and the
                     * only thing this picks is *when* the handshake happens. Ticked beside the default
                     * port of 587 it produced a TLS handshake against a server waiting to say
                     * `220 … ESMTP`, and every send failed with an OpenSSL sentence about record
                     * headers. The port it belongs to is in the name so the pair can be read together.
                     */
                    smtpSecure: {
                        type: "boolean",
                        title: "Implicit TLS (port 465)",
                        description:
                            "On for a server that expects TLS from the first byte, which is what port 465 is " +
                            "for. Off for port 587, where the connection starts in the clear and is upgraded " +
                            "with STARTTLS before anything is sent. Either way it is encrypted.",
                        default: false
                    },
                    /**
                     * The mirror's depth. Not "sync everything": the risk register's line about bulk
                     * loading melting the upstream server is the reason this exists and has a modest
                     * default (§7.7's "never a sync-all path", which applies to mail just as much).
                     */
                    recent: {
                        type: "integer",
                        title: "Messages to mirror per folder",
                        description:
                            "How much of each folder is fetched the first time, and the most any one check " +
                            "fetches. Older mail follows in the background when the whole history is imported.",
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
                     * Whether this account's whole past belongs here (ADR 0027).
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
                    /**
                     * The folders this account does not want (ADR 0155), by upstream path.
                     *
                     * Stored as the **excluded** ones, so a folder the server grows later is shown and
                     * mirrored without anybody having to tick it. A hidden folder is not polled and not
                     * imported; its container and what is already in it stay, so ticking it again
                     * picks up where it left off. Empty folders are hidden without being listed here.
                     */
                    hiddenFolders: {
                        type: "array",
                        items: { type: "string" },
                        title: "Folders",
                        description:
                            "Untick a folder to hide it and stop mirroring it. Folders that are empty on " +
                            "the server are hidden on their own; Inbox, Drafts and Sent always show.",
                        default: [],
                        "x-note-children": { type: "mail-folder", value: "path" }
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
             * The account's own actions (ADR 0027).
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
            // The mailbox names its folders; a folder renamed here would stop matching the IMAP path it is.
            derived: true,
            // Written by the mirror for a folder the account unticked, or one empty on the server, so
            // the sidebar leaves it out the same way the account's own rail does (ADR 0155).
            hiddenBy: "hidden",
            // Its text is the subject line of every conversation in it — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "Mail folder",
            icon: "folder",
            // Real containment — a folder belongs to an account or to another folder — with `offered`
            // off, because folders arrive from the server rather than from a menu.
            creatableIn: ["mail-account", "mail-folder"],
            // A folder holds **conversations** and no loose messages: a mail is a conversation from
            // the first one (ADR 0027), and this list is what enforces it — the registry refuses a
            // message filed anywhere but in a thread, which is the check doing exactly what it is for.
            //
            // A `mail-draft` is a mail that has not gone yet, and a new one written to somebody who is
            // not already in a conversation belongs directly in a folder. And a **link**, which is how
            // a folder holds mail that is filed elsewhere (ADR 0027): the reply you sent lives in the
            // conversation it answers, and `Sent` says so by pointing at it rather than by keeping a
            // second copy that drifts.
            contains: ["mail-folder", "mail-thread", "mail-draft", "link"],
            offered: false,
            // Not structural: opening a folder shows its messages (§7.6). It has children *and* a view.
            structural: false,
            referencable: true,
            copyable: false
        },
        {
            type: "mail-thread",
            // A conversation is named by its subject, which the people writing it decide.
            derived: true,
            // Its text is every message in the conversation — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            // A folder's filter finds a conversation by who wrote its latest mail and to whom — the people
            // its row names — as well as by its subject.
            filterFields: ["summary.latest.from", "summary.latest.fromName", "summary.latest.to"],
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
            // The title **is** the Subject header. A rename stuck — nothing overwrote it — and that is the
            // worse outcome: search, the agent's `write-a-reply` skill and every reply built from it then
            // read a subject the mail does not have.
            derived: true,
            // A folder lists its mails as links to these, and its filter matches the sender and the
            // recipients through the link — the names on the row — as well as the subject.
            filterFields: ["from", "fromName", "to"],
            name: "Mail message",
            icon: "mail",
            // A conversation and nothing else (ADR 0027). A message's parent *is* the conversation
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
            // A draft's row names who it is going to.
            filterFields: ["to"],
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
