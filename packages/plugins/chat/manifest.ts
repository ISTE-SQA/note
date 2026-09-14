import type { PluginManifestInput } from "@note/protocol";

/**
 * The agent's chat (Note.md §8.1, ADR 0049, ADR 0052).
 *
 * No `containerTypes`. `chat` is a **platform** type and has to be: the server creates the container,
 * a job runs the turn, every settled message is written into a document by a projection (ADR 0051),
 * and `GET /containers/:id/text` answers from the transcript rows with no browser in sight. What was
 * never the platform's business is the *picture* of it — and the argument that kept it there ("the
 * agent's authority is the user's whole ACL, which no plugin may hold") is about the **runner**, not
 * about a view that acts as the signed-in user like every other plugin frontend (§2.4.3).
 *
 * Three declarations, and they are exactly the three things a conversation needs from the platform:
 *
 * - `api` — the chats themselves and the models on offer. Every route is `requirePermission`-checked
 *   on the container, as it was when this code was in the shell.
 * - `channels` — `agent`, which carries a turn *as it is written*. A transcript that showed an answer
 *   only once it had finished would be a worse product, and there is no polling that fixes it.
 * - `preferences` — where new chats go and what mode they start in. Both are read by the server where
 *   a chat is created, so they are the user's platform settings rather than this plugin's. They were
 *   left out when the toolbar moved here from the shell, and the shell drops an undeclared key: for
 *   four weeks choosing a folder said "New chats go to …" and changed nothing, and the first chat made
 *   a second folder called Chats.
 *
 * Approvals **are** here now, for the ones that name a chat (ADR 0091). ADR 0035 gave them all to the
 * shell because a workflow could raise one with no conversation anywhere near it; a graph's steps run
 * unattended since ADR 0091, so what is left asking is a tool call in a turn somebody is watching, and
 * it is drawn on that turn's rail. Both halves are already declared above and neither is new reach:
 * the request rides the `agent` channel, the answer goes back on it, and `/api/agent/approvals` is
 * what a window that missed the push refetches. The shell keeps the dialog for a question with no
 * chat to draw it in — the `ask` node, which is the only one left.
 */
export const manifest = {
    id: "dev.note.chat",
    name: "Chat",
    description: "The agent's conversations: the transcript, the composer, and the tab they live in.",
    icon: "sparkles",
    renders: ["chat"],
    platform: {
        api: ["/api/chats", "/api/agent"],
        channels: ["agent"],
        preferences: ["defaultChatFolderId", "defaultAgentMode"]
    },
    containerTypes: [],
    triggers: []
} satisfies PluginManifestInput;
