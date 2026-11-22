import type { UserSettings, UserSettingsUpdate } from "@note/protocol";
import type { ContentWriter } from "../containers/content.js";
import type { ContainerService } from "../containers/service.js";
import type { Logger } from "../logger.js";
import type { TextProjector } from "./operations/registry.js";

/**
 * What the assistant remembers about a person, between conversations (ADR 0050).
 *
 * It is a **document in their own tree** — `Memory`, made the first time anything is remembered —
 * and that is the whole design. The alternative is the usual one: a private
 * table with embeddings, a retrieval step, and a memory the person it is about cannot read, cannot
 * correct and cannot delete a line of. In a platform where everything is a container, the container
 * *is* the feature: it shows up in the sidebar, it is searchable, it exports, and forgetting
 * something is deleting a line from a document.
 *
 * Two limits are deliberate and both are about the same thing — this text is read into **every**
 * turn:
 *
 *  - it is **capped** when it goes into the prompt, so a memory somebody let grow does not turn into
 *    a tax on every conversation, paid in the context window compaction exists to protect;
 *  - it is never **created** by reading. A turn that looks and finds nothing leaves nothing behind;
 *    only `remember` makes the document.
 */

/** What the document is called when it is made. Only the name is ours; it is an ordinary document. */
const memoryTitle = "Memory";
const memoryType = "document";

/** How much of it the model is given. Roughly a page — enough for facts, not for a diary. */
export const memoryLimit = 4000;

export interface MemoryDeps {
    containers: ContainerService;
    content: ContentWriter;
    text: TextProjector;
    users: {
        settingsOf(userId: string): Promise<UserSettings>;
        updateSettings(userId: string, patch: UserSettingsUpdate): Promise<unknown>;
    };
    /** Where new chats go (`ChatService.home`), which is where the memory is made (ADR 0050). */
    home(userId: string): Promise<{ id: string }>;
    /** Whether anybody besides the owner reaches this container, by a grant on it or above it. */
    shared(containerId: string): Promise<boolean>;
    log: Logger;
}

/** The person's Memory document: read into every turn, appended to by `remember` (ADR 0050). */
export class MemoryStore {
    constructor(private readonly deps: MemoryDeps) {}

    /**
     * The memory document, if this person has one.
     *
     * The pointer is checked rather than trusted, exactly as the `Chats` folder's is: a document can
     * be trashed, moved, or turned into something else, and a pointer that no longer resolves is
     * treated as absent.
     */
    async find(userId: string): Promise<string | undefined> {
        const settings = await this.deps.users.settingsOf(userId);
        const chosen = settings.memoryContainerId;
        if (!chosen) {
            return undefined;
        }
        try {
            const container = await this.deps.containers.get(userId, chosen);
            return container.type === memoryType && container.deletedAt === null ? container.id : undefined;
        } catch {
            return undefined;
        }
    }

    /** What the model is told, capped, through the projection door (ADR 0036). Empty when there is none. */
    async read(userId: string): Promise<string> {
        const containerId = await this.find(userId);
        if (!containerId) {
            return "";
        }
        try {
            const projected = await this.deps.text.project(userId, containerId);
            const text = projected.text.trim();
            return text.length > memoryLimit ? `${text.slice(0, memoryLimit)}\n…` : text;
        } catch (error) {
            // A memory that cannot be read is not a turn that should fail.
            this.deps.log.warn({ err: error, userId }, "could not read the memory document");
            return "";
        }
    }

    /** Appends one line, making the document the first time. Answers with where it went. */
    async remember(userId: string, line: string): Promise<{ containerId: string; created: boolean }> {
        const existing = await this.find(userId);
        if (existing) {
            await this.deps.content.write(userId, existing, memoryType, `- ${line}`, "append");
            return { containerId: existing, created: false };
        }

        const made = await this.deps.containers.create(userId, {
            type: memoryType,
            parentId: await this.place(userId),
            title: memoryTitle,
            icon: "brain",
            config: null,
            linkTo: null
        });
        await this.deps.users.updateSettings(userId, { memoryContainerId: made.id });
        await this.deps.content.write(
            userId,
            made.id,
            memoryType,
            `# ${memoryTitle}\n\nWhat the assistant has been told to remember. Edit or delete any line; it is an\nordinary document.\n\n- ${line}`,
            "replace"
        );
        return { containerId: made.id, created: true };
    }

    /**
     * Where a new memory document goes: beside the conversations it came out of (ADR 0050).
     *
     * Only when nobody else reaches that folder. A chat folder can be any folder, including one shared
     * with a colleague, and a share travels down the tree — so a memory made there would be read by
     * them, and with `edit` rewritten by them, into every turn of somebody else's assistant. The private
     * root is where it goes instead. Checked once, when the document is made; moving it afterwards is
     * the user's decision, the same as moving anything else.
     */
    private async place(userId: string): Promise<string> {
        try {
            const home = await this.deps.home(userId);
            if (!(await this.deps.shared(home.id))) {
                return home.id;
            }
        } catch (error) {
            // A folder that cannot be found or made is no reason to forget what was said.
            this.deps.log.warn({ err: error, userId }, "could not place the memory beside the chats");
        }
        return (await this.deps.containers.ensureUserRoot(userId)).id;
    }
}
