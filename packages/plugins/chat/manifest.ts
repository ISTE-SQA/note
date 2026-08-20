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
 * Two declarations, and they are exactly the two things a conversation needs from the platform:
 *
 * - `api` — the chats themselves and the models on offer. Every route is `requirePermission`-checked
 *   on the container, as it was when this code was in the shell.
 * - `channels` — `agent`, which carries a turn *as it is written*. A transcript that showed an answer
 *   only once it had finished would be a worse product, and there is no polling that fixes it.
 *
 * Approvals are **not** here (ADR 0035). One is addressed to the person and blocks a job wherever
 * they happen to be looking — a workflow raises one with no conversation anywhere near it — so the
 * shell keeps them, and the dialog it draws over everything.
 */
export const manifest = {
    id: "dev.note.chat",
    version: "0.1.0",
    name: "Chat",
    description: "The agent's conversations: the transcript, the composer, and the tab they live in.",
    icon: "sparkles",
    renders: ["chat"],
    platform: { api: ["/api/chats", "/api/agent"], channels: ["agent"] },
    containerTypes: [],
    triggers: []
} satisfies PluginManifestInput;
