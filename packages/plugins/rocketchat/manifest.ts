import { contactSearchArgsSchema, sendInvitationArgsSchema } from "@note/plugin-api";
import type { PluginManifestInput } from "@note/protocol";

/**
 * RocketChat: a server the user adds, its channels, and the messages in them.
 *
 * The same three shapes as mail, for the same reasons (ADR 0010) — a server is an account container
 * with a `configSchema` and a secret; a channel and a message are mirrored containers nobody creates
 * by hand; a message's body is markdown declared `document@1`, so the platform can search it, the
 * agent can read it and a document can embed it without this plugin running.
 *
 * **Nothing bulk-loads by itself.** Adding the account mirrors the *rooms* and none of their
 * messages: a room is read when somebody opens it, one page at a time, and kept up to date only from
 * then on. "Never a sync-all path" is not a preference — a company's RocketChat has years of
 * messages in a hundred rooms, and this is a mirror, not an archive migration. One room can be asked
 * for in full from its context menu (ADR 0023), which is a person deciding, at a pace the server
 * would not notice, and stoppable.
 *
 * **Files are kept.** RocketChat's retention deletes attachments; a copy that lives here outlives it,
 * and that is the *especially* important half.
 */
/**
 * What the agent may draft for a command's form (ADR 0231): `{ field: value }`, a field named as
 * `rocketchat.commands` lists it (`poll/option-0`) or by its label. Kept on the draft and put into the
 * form when a person runs the command; the person reads it there and submits, or does not.
 */
/** Steps on the server in a form, in order (ADR 0231). Each a control's words, or a menu with a value. */
const pressesSchema = {
    type: "array",
    description:
        "Presses in the form on the server, in order, at most 20: a button by its words, or " +
        '{ "control": "<menu field>", "value": "<choice>" } for a menu — e.g. checkForm\'s stepsNeeded. Never the submit.',
    items: {
        type: "object",
        properties: {
            control: { type: "string", description: "A button's words, or a menu's field." },
            value: { type: "string", description: "For a menu: the choice." }
        },
        required: ["control"]
    }
};

/** What `rocketchat.checkForm` and `rocketchat.draftForm` take (ADR 0231). */
const formArgs = {
    command: {
        type: "string",
        description: "The command line, e.g. '/poll Lunch on Friday?' — one of the commands that open a form."
    },
    answers: {
        type: "object",
        description:
            "What to fill in, as { field: value }, fields as rocketchat.commands lists them (blockId/actionId " +
            "or label); a numbered row takes one list under its name. Checked against the form: a field it " +
            "does not have, or a choice it does not offer, is refused with the reason.",
        additionalProperties: true
    }
};

export const manifest = {
    id: "dev.note.rocketchat",
    name: "RocketChat",
    description: "RocketChat servers, mirrored into the tree as channels and messages.",
    icon: "message-circle",
    backend: {
        events: ["container.changed"],
        /**
         * Posting a message, and nothing else (ADR 0042). A message written offline and posted on
         * reconnect is the same message. A **reaction** is not on this list on purpose: it is cheap,
         * it is ambiguous three days later, and ADR 0035 already treats it as a push.
         */
        /*
         * Three, and each is a thing this product puts on somebody else's server that is the same act
         * an hour later. `react` and `edit` join `send` because neither is read from: the composer
         * emits an id it already had, and a reaction only ever toasts on failure. Both are replayed
         * with the key they were queued with, so a drained outbox cannot double-post a correction or
         * flip a reaction back off.
         *
         * A late edit landing over somebody else's is not a conflict to resolve — mirrors of external
         * systems are one-way last-write-wins by decision, and that is as true for a
         * correction written on a train as for one written at a desk.
         */
        deferrable: ["send", "react", "edit"]
    },
    triggers: [
        {
            id: "rocketchat.message",
            name: "Chat message received",
            configSchema: {
                type: "object",
                properties: {
                    channel: { type: "string", title: "Channel name" },
                    contains: { type: "string", title: "Message contains" }
                }
            },
            /** What the trigger fires with — one output port per property (ADR 0037). */
            payloadSchema: {
                type: "object",
                properties: {
                    container: { type: "string", description: "The message that arrived." },
                    channel: { type: "string", description: "The room's name." },
                    from: { type: "string", description: "Who sent it, as their handle." },
                    /**
                     * The same person as `from`, written as they are on their profile — and the same
                     * string a direct message's room is named with, which is why both are here.
                     *
                     * A notification built from `from` and `channel` alone reads
                     * `anna.meier in Anna Meier` in a one-to-one, because those are two renderings of
                     * one person: a handle and a display name. Empty for an account that has no
                     * display name, so a graph that wants one name for certain asks for
                     * `coalesce(fromName, from)`.
                     */
                    fromName: { type: "string", description: "Who sent it, as their display name." },
                    /**
                     * Read out rather than marked up, because a notification shows it as it is: an
                     * `:emoji:` is the character, emphasis is its words, a quote is left out, an embed
                     * is its title in brackets (`readableText`). Lines are kept.
                     */
                    text: { type: "string", description: "What it says, as plain text to read — for a notification." },
                    markdown: {
                        type: "string",
                        description: "What it says, as markdown — for writing it into a document."
                    },
                    /**
                     * Whether this is a one-to-one conversation (ADR 0057).
                     *
                     * The mirror has always known — a room's `kind` is `d`, and the room container's
                     * config says so — and the platform did not: a graph could reach it only by
                     * guessing from the folder the message sits under, which is a folder a person may
                     * rename.
                     *
                     * A boolean rather than the room kind, because what a workflow asks is "is there
                     * one other person here". `c` and `p` are a distinction about who may join, which
                     * is the rail's business and not a branch's. It wires straight into a `branch`,
                     * whose condition is then `value`.
                     */
                    direct: { type: "boolean", description: "Whether this is a one-to-one conversation." },
                    sentAt: { type: "string", description: "An ISO instant." }
                }
            }
        },
        {
            /**
             * Somebody reacted to a message (ADR 0037's sample workflow).
             *
             * A reaction is the cheapest signal a person can send, which is exactly what makes it a
             * good door into a workflow: 📌 on a message to file it, ✅ to mark it dealt with. It says
             * *this one*, by a person, with no typing and nothing to configure upstream.
             *
             * It fires only for a reaction that arrives on a message this mirror **already has**. A
             * message being mirrored for the first time brings its reactions with it and announces
             * none of them, for the reason the message trigger backfills silently: the first sync of
             * a room a year old would otherwise run somebody's workflow a thousand times.
             *
             * There is no loop to worry about here, and it is worth saying why: this plugin cannot
             * react. ADR 0042 lists `send` as the one deferrable action and calls a reaction a push,
             * so nothing a workflow does can produce the event that started it.
             */
            id: "rocketchat.reaction",
            name: "Reaction received",
            configSchema: {
                type: "object",
                properties: {
                    channel: { type: "string", title: "Channel name" },
                    emoji: { type: "string", title: "Emoji", description: "Such as :pushpin:. Any, if left empty." }
                }
            },
            payloadSchema: {
                type: "object",
                properties: {
                    container: { type: "string", description: "The message that was reacted to." },
                    channel: { type: "string", description: "The room's name." },
                    emoji: { type: "string", description: "The reaction, as :shortcode: — what a filter matches." },
                    char: { type: "string", description: "The reaction as the emoji itself, such as 👍 — to show." },
                    from: { type: "string", description: "Who reacted, as their handle." },
                    text: {
                        type: "string",
                        description: "What the message says, as plain text to read — for a notification."
                    },
                    markdown: { type: "string", description: "What the message says, as markdown." },
                    author: { type: "string", description: "Who wrote the message, as their handle." },
                    /**
                     * The message's author as they are written on their profile. There is no such
                     * port for the *reactor*: a reaction arrives as a list of handles and nothing
                     * else, so this mirror cannot name that person without asking upstream once per
                     * reaction, for ever.
                     */
                    authorName: { type: "string", description: "Who wrote the message, as their display name." },
                    /** Whether this is a one-to-one conversation. See `rocketchat.message` (ADR 0057). */
                    direct: { type: "boolean", description: "Whether this is a one-to-one conversation." },
                    reactedAt: { type: "string", description: "An ISO instant." }
                }
            }
        }
    ],
    containerTypes: [
        {
            type: "rocketchat-server",
            // Its text is the room list, and every room's name — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "RocketChat server",
            icon: "message-circle",
            creatableIn: ["directory"],
            contains: ["rocketchat-group", "rocketchat-people"],
            // Not structural any more: a server *is* the client — the rail of rooms and the
            // conversation beside it — and a place the shell refuses to open is a place nobody can
            // use as one. Its sections are still in the tree, and still expand there.
            structural: false,
            /**
             * **This server is the application over everything under it** (ADR 0028).
             *
             * A message opened from anywhere — the palette, a folder's own panel, an embed in a
             * document, a reference, a notification — opens *this*, with the room selected and the
             * message scrolled to and lit. The
             * alternative is what happened before: one mirrored message in a tab, with no room
             * around it, no history above it and no composer below it, which is technically what was
             * found and is not what anybody meant.
             *
             * The channel below deliberately does **not** declare it. Where two capturing claims
             * nest the outermost wins, so declaring it there would change nothing; and the reason it
             * would change nothing is the reason it is right — a channel is not a smaller
             * RocketChat, it is a room in this one.
             *
             * It says nothing about what a search *covers*: open a channel and `Ctrl+F` searches that
             * channel, exactly as before.
             */
            openCapture: true,
            referencable: true,
            copyable: false,
            requiresConfiguration: true,
            configSchema: {
                type: "object",
                required: ["url", "auth", "username", "password", "token"],
                properties: {
                    url: {
                        type: "string",
                        title: "Server URL",
                        description: "For example https://chat.example.com — no trailing path."
                    },
                    /**
                     * How this account signs in (ADR 0010). A personal access token is the better
                     * answer where the server allows one — it is revocable on its own, it survives a
                     * password change, and it is the only one of the two that gets past two-factor
                     * authentication.
                     */
                    auth: {
                        type: "string",
                        title: "Sign-in",
                        enum: ["password", "token"],
                        default: "password",
                        "x-note-enum-labels": {
                            password: "Username and password",
                            token: "Personal access token"
                        }
                    },
                    username: {
                        type: "string",
                        title: "Username",
                        "x-note-visible-when": { field: "auth", equals: ["password"] }
                    },
                    password: {
                        type: "string",
                        title: "Password",
                        "x-note-visible-when": { field: "auth", equals: ["password"] }
                    },
                    token: {
                        type: "string",
                        title: "Personal access token",
                        description: "Made under My Account → Personal Access Tokens on the server.",
                        "x-note-visible-when": { field: "auth", equals: ["token"] }
                    },
                    recent: {
                        type: "integer",
                        title: "Messages per page of history",
                        description:
                            "How much is fetched when a room is first mirrored, and each time you " +
                            "scroll further back into it.",
                        default: 100
                    },
                    trustFiles: {
                        type: "boolean",
                        title: "Show files without asking",
                        description:
                            "Pictures and documents posted on this server open directly, without " +
                            '"Mark it safe" first. Turning it off asks again for files that arrive after.',
                        default: true
                    }
                }
            },
            secrets: ["password", "token"],
            /**
             * The chat half of the platform's contacts: the people mirrored from this server,
             * and a direct message as the way to invite one of them.
             *
             * Declared on the *server* rather than on the person, because "who do you know" is a
             * question about the account, and the answer spans every person under it.
             */
            capabilities: [
                {
                    name: "contacts.search",
                    /** Reads the people this server has already mirrored. Contacts nobody. */
                    risk: "read",
                    description: "People on this chat server, by name or handle.",
                    argsSchema: contactSearchArgsSchema
                },
                {
                    name: "contacts.sendInvitation",
                    description: "Sends an invitation to somebody here as a direct message.",
                    // The agent may write the guest list and may not tell anybody.
                    humanOnly: true,
                    argsSchema: sendInvitationArgsSchema
                }
            ]
        },
        {
            /**
             * One of RocketChat's three sidebar sections — discussions, channels, direct messages —
             * as a folder in the tree.
             *
             * It has a view as well as children, and the view is the *same* room list the server has,
             * showing this section alone. That is the shape RocketChat's own client has: the sidebar
             * is grouped, and a group is a thing you can collapse and look at on its own.
             */
            type: "rocketchat-group",
            // One of three fixed headings the mirror creates — Channels, Discussions, Direct messages.
            derived: true,
            // Its text is the names of the rooms in this section — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "Room group",
            icon: "messages-square",
            creatableIn: ["rocketchat-server"],
            contains: ["rocketchat-channel"],
            offered: false,
            structural: false,
            referencable: true,
            copyable: false
        },
        {
            type: "rocketchat-channel",
            // Shared from another app: a draft in the room, with the text and the files in it, which the
            // person reads over and sends. Never sent from here (CLAUDE.md §4.5).
            share: { accepts: ["text", "files"], label: "Write a message" },
            // The server names the room. The mirror writes **the title and the icon** back whenever either
            // differs from upstream, so both halves of the appearance dialog were undone by the next sync.
            derived: true,
            // Its text is the whole transcript — each already indexed under the container it belongs to,
            // so indexing it here too returns this container for words it never said itself.
            textSummarisesChildren: true,
            name: "Channel",
            icon: "hash",
            creatableIn: ["rocketchat-group"],
            // Messages, and the ones that have not been sent yet.
            contains: ["rocketchat-message", "rocketchat-draft"],
            offered: false,
            // A channel has children *and* a view: the conversation is the view, and the tree lists it.
            structural: false,
            referencable: true,
            copyable: false,
            /**
             * The room's own actions (ADR 0023), in the tree because that is where a room is a thing
             * rather than a conversation you are in the middle of reading.
             *
             * "Fetch the whole history" is the deliberate exception to the paragraph at the top of
             * this file: nothing bulk-loads *by itself*, and a person asking for one room to be
             * archived here is not the mirror deciding to have every room.
             */
            capabilities: [
                {
                    name: "rocketchat.commands",
                    /** Reads what is mirrored on the server container. Runs nothing (ADR 0231). */
                    risk: "read",
                    description:
                        "The slash commands this room's server has, and the fields of the forms their apps " +
                        "open — what a draft's `answers` fill in. Runs nothing.",
                    argsSchema: { type: "object", properties: {} }
                },
                {
                    name: "rocketchat.checkForm",
                    /** Checks answers against a remembered form. Writes nothing (ADR 0231). */
                    risk: "read",
                    description:
                        "Checks a form draft before it is made: answers with the answers cleaned to the form's " +
                        "own fields and choices, or with what does not fit and why. Writes nothing.",
                    argsSchema: { type: "object", properties: formArgs, required: ["command"] }
                },
                {
                    name: "rocketchat.draftForm",
                    /**
                     * Writes a draft into a mirrored room, as `create_container` there does: always asks.
                     * Only after the same check `checkForm` makes, so what is approved is what is made.
                     */
                    risk: "confirm",
                    description:
                        "Drafts the form an app's command opens (e.g. /poll) in this room, for the person to " +
                        "submit — the only way to draft one. Checks the answers first and makes nothing if they " +
                        "do not fit; call rocketchat.checkForm before. With `presses` (checkForm's stepsNeeded) " +
                        "it also opens the form on the RocketChat server and presses them, so the form is " +
                        "complete — all in this one approval. `draftId` replaces an earlier draft.",
                    argsSchema: {
                        type: "object",
                        properties: {
                            ...formArgs,
                            title: { type: "string", description: "A short label; the form's title when left out." },
                            presses: pressesSchema,
                            draftId: { type: "string", description: "A form draft of this room's to replace." }
                        },
                        required: ["command"]
                    }
                },
                {
                    name: "rocketchat.formSteps",
                    /**
                     * Every step reaches the app on the RocketChat server — running the command, and each
                     * press — so it always asks, once, with the steps shown (ADR 0231). Never the submit.
                     */
                    risk: "confirm",
                    description:
                        "Steps on the RocketChat server in a form draft of this room: opens its form (runs the " +
                        "command) if it is not open yet, then presses the form's controls in order — a button by " +
                        'its words ("Add a choice"), a menu by its field with a value — so the form is ' +
                        "complete when the person opens it. Never submits; that is the person's. `command` " +
                        "must be the draft's command line, as rocketchat.draftForm answered it, so the person " +
                        "approving sees what runs; a draft whose form is something else is refused with what " +
                        "it is. Answers with the steps done and the form's fields and values now.",
                    argsSchema: {
                        type: "object",
                        properties: {
                            draftId: { type: "string", description: "The form draft, from rocketchat.draftForm." },
                            /**
                             * Required although the service knows it: the approval question shows the
                             * arguments, and this is the one that says what will run (review 2026-12-14, M15).
                             */
                            command: {
                                type: "string",
                                description:
                                    "The draft's command line, e.g. /poll Lunch? — what rocketchat.draftForm " +
                                    "answered as `command`. For a form an app opened from a button in a message, " +
                                    "the form's title."
                            },
                            presses: pressesSchema
                        },
                        required: ["draftId", "command"]
                    }
                }
            ],
            actions: [
                {
                    id: "fetchAll",
                    /** Reads the room back to its first message. Always asks, in either mode. */
                    risk: "confirm",
                    name: "Import the whole history",
                    icon: "history",
                    description: "Reads this room back to its first message and imports it in order.",
                    confirm:
                        "This reads the entire room from RocketChat, a page every second or so, and " +
                        "then replaces the messages mirrored here with it (ADR 0069). A busy room can " +
                        "take a long time; it runs in the background and you can stop it while it is " +
                        "still reading."
                },
                {
                    id: "stopFetching",
                    /**
                     * Only ever does less than is already happening, so it is safe by construction.
                     * `permission: "view"` says who may ask for it, which is a different question —
                     * hence a class of its own rather than one derived from the permission.
                     */
                    risk: "write",
                    name: "Stop fetching this room",
                    icon: "circle-stop",
                    description: "Ends the fetch after the page in flight. What is here stays here.",
                    permission: "view"
                },
                {
                    id: "refresh",
                    /** One bounded check for new messages, against the turn's pull budget (ADR 0035). */
                    risk: "write",
                    name: "Check for new messages",
                    icon: "refresh-cw",
                    // Not "every thirty seconds" any more: since ADR 0069 a server with a live socket
                    // is *told*, and messages land in the time a round trip takes. The tick behind
                    // this is the fallback for a server whose socket is down, plus a full listing
                    // every fifteen minutes for the things a message stream does not carry.
                    description: "New messages arrive on their own. This asks straight away.",
                    permission: "view"
                }
            ]
        },
        {
            /**
             * The people on a server, as a folder of them.
             *
             * Beside the room sections rather than inside one: a person is not a room, and the same
             * person is in several of them. Structural, because it is a folder and nothing else —
             * opening it shows what is in it.
             */
            type: "rocketchat-people",
            // The heading the mirror files people under.
            derived: true,
            name: "People",
            icon: "users",
            creatableIn: ["rocketchat-server"],
            contains: ["rocketchat-user"],
            offered: false,
            structural: true,
            referencable: false,
            copyable: false
        },
        {
            /**
             * One person on a chat server: their face, their handle, what they are doing, and the way
             * to start talking to them.
             *
             * A container rather than a username on a message, because everything a person needs to be
             * — openable, searchable, linkable from a document, invitable to an appointment — is
             * something only a container is here. It is also where the platform's contacts come from
             * for this plugin: a chat user carries an address as well as a handle, so the same
             * human can be reached either way.
             */
            type: "rocketchat-user",
            // A person is named by their account on the server, not here.
            derived: true,
            name: "Person",
            icon: "user",
            creatableIn: ["rocketchat-people"],
            contains: [],
            offered: false,
            structural: false,
            referencable: true,
            copyable: false,
            capabilities: [
                {
                    name: "rocketchat.startDirectMessage",
                    /** Creates the conversation upstream, which the other person sees as you starting one. */
                    risk: "never",
                    description:
                        "Opens the direct conversation with this person, creating it upstream if it " +
                        "does not exist yet, and answers with the room container.",
                    argsSchema: {
                        type: "object",
                        properties: {
                            containerId: { type: "string", description: "The person to talk to." }
                        },
                        required: ["containerId"]
                    }
                }
            ]
        },
        {
            type: "rocketchat-message",
            // What somebody said. A record of it that this instance may rewrite is not a record.
            derived: true,
            name: "Message",
            icon: "message-square",
            creatableIn: ["rocketchat-channel"],
            // An uploaded file, kept locally because RocketChat's retention will not keep it —
            // and whatever a draft holds, because a message sent from Note *is* its draft (ADR 0025):
            // the table made in the box moves under the message it was written in.
            contains: ["file", "table"],
            offered: false,
            referencable: true,
            copyable: false,
            // Titled with its own first line (`titleOf`), which is not what anybody called it: search
            // ranks it as the text it is, below the room and the person a name search is for.
            titleIsExcerpt: true,
            crdt: { schema: "document@1" }
        },
        {
            /**
             * A message that has not been sent — what you are in the middle of writing.
             *
             * A draft used to be a string in view state, which survived a pane being split and
             * nothing else: close the tab and the half-typed message was gone. It is a container now
             * for the same reasons mail's is — it holds a `document@1` body, so the composer is the
             * real editor over a real document and a message can therefore **embed a container**,
             * which needs an id to point at and somewhere for its rendered copy to be stored.
             *
             * **`offered`, which is how the agent reaches it.** The agent may draft a chat message
             * and never send one. It creates containers; there is no send tool and no send capability,
             * and the only path to RocketChat's API is a button a person presses. A draft written by
             * the agent turns up in the room's composer, ready to be read and sent by a human.
             *
             * An empty one does not outlive the view that made it: the composer removes it when the
             * room is closed, so a room somebody glanced at gains nothing.
             */
            type: "rocketchat-draft",
            name: "Draft message",
            icon: "pencil-line",
            creatableIn: ["rocketchat-channel"],
            // What an embedded container is rendered into on the way out, and a table because a
            // message can make one (`/table`) rather than being sent somewhere else to do it.
            contains: ["file", "table"],
            offered: true,
            referencable: true,
            copyable: false,
            crdt: { schema: "document@1" },
            agentSchema: {
                create: {
                    type: "object",
                    required: ["title"],
                    properties: {
                        title: { type: "string", description: "A short label. The message itself is the body." },
                        content: {
                            type: "string",
                            description:
                                "The message, as markdown. Reference another container with " +
                                "!embed[<containerId>] on a line of its own; it is rendered and " +
                                "attached when a person sends this. A form an app opens (/poll) is " +
                                "drafted with rocketchat.draftForm, not here."
                        }
                    }
                },
                edit: {
                    type: "object",
                    properties: {
                        title: { type: "string" },
                        content: { type: "string", description: "Replacement message text." },
                        append: { type: "string", description: "Markdown added to the end." }
                    }
                }
            }
        }
    ]
} satisfies Omit<PluginManifestInput, "frontend">;
