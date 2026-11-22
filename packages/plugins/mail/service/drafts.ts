import { configOf, type Container } from "@note/protocol";
import type { Logger, PluginServiceClient } from "@note/plugin-sdk-server";
import { summarise, threadDates, withSummary } from "../src/lib/thread.js";

/**
 * The account's **Drafts** folder, and the links that keep it complete (ADR 0027).
 *
 * An unsent mail lives where it will be sent from: a reply belongs inside the conversation it answers,
 * because that is what it is about and where it is written (ADR 0025). Which is right, and which means
 * that until now the only way to find one was to remember which conversation you left it in — a
 * mailbox with no answer to "what have I started and not finished".
 *
 * So the drafts folder holds **links**, exactly as `Sent` holds links to the replies filed into their
 * conversations. Nothing moves, the composer stays where it was written, and one place lists every
 * unsent mail in the account. A draft written straight into the drafts folder — the `Write` button's
 * — is simply already there and gets no link.
 *
 * **Kept by events, not by sweeping.** A draft is created and destroyed by people and by the agent,
 * far more often than a mailbox is polled, and walking every conversation in the account once a minute
 * to find the three that hold one is the bulk-loading pattern this plugin exists to avoid. The events
 * are the platform's own `container.changed`, which the service is already subscribed to. What the
 * event stream cannot cover — drafts written before this folder existed, or while the service was
 * down — is covered once, by {@link backfill}, and recorded on the account so it never runs twice.
 */

const ROLE = "drafts";
/** The key the mirror records a folder's purpose under. One word, in one place. */
const ROLE_KEY = "role";

function textAt(container: Container, key: string): string | undefined {
    const value = configOf(container)[key];
    return typeof value === "string" ? value : undefined;
}

export interface DraftIndexDeps {
    client: PluginServiceClient;
    logger: Logger;
}

/**
 * Keeps each account's Drafts folder complete: a link there to every draft written elsewhere in the
 * account, kept by the change stream, with a one-time {@link backfill} for what the stream missed.
 */
export class DraftIndex {
    constructor(private readonly deps: DraftIndexDeps) {}

    /**
     * A container changed somewhere. Only two kinds matter here, and everything else costs one type
     * check — including the links this class writes itself, which arrive back through the same stream
     * and would otherwise be an excellent way to build an infinite loop.
     */
    async follow(event: { containerId: string; change: string }): Promise<void> {
        if (event.change !== "created" && event.change !== "deleted") {
            return;
        }
        // Every container's change arrives here, most of them not this service's to read, and raising
        // would stop the mirror's handling of the event (see the catch below).
        const container = await this.deps.client.getContainer(event.containerId).catch((error: unknown) => {
            this.deps.logger.debug(`could not read the changed container ${event.containerId}`, error);
            return undefined;
        });
        if (container?.type !== "mail-draft") {
            return;
        }
        try {
            if (event.change === "created" && !container.deletedAt) {
                await this.link(container);
            } else {
                await this.unlink(container);
            }
            // The row the conversation draws says whether a reply is waiting in it (ADR 0027), and
            // this handler is the one place that knows a draft has appeared or gone.
            await this.countInto(container);
        } catch (error) {
            // A drafts folder that is one row out of date is worth strictly less than a service that
            // stops mirroring mail, which is what raising here would risk.
            this.deps.logger.warn(`could not index the draft ${container.id}`, error);
        }
    }

    /**
     * The folder itself, created if the account has none.
     *
     * Called by the mirror on every account pass, which is what makes it appear for an account
     * configured before this existed. The server's own `\Drafts` folder is used when it declares one,
     * so an account does not end up with two folders called Drafts — one holding what other clients
     * have left there, one holding what this one has.
     */
    async ensureFolder(accountId: string, children: Container[]): Promise<Container> {
        // By id, later entries winning: the pass hands over the listing it started with and then its own
        // copies, which carry the role it has just recorded.
        const byId = new Map(children.map((child) => [child.id, child]));
        const candidates = [...byId.values()].filter(
            (child) => child.type === "mail-folder" && textAt(child, ROLE_KEY) === ROLE
        );
        const upstream = candidates.find((child) => textAt(child, "path"));
        if (upstream) {
            // A folder of ours made before the server's own had a role (ADR 0164). Two folders called
            // Drafts, new drafts going into the one other clients cannot see: emptied into the server's.
            for (const ours of candidates.filter((child) => !textAt(child, "path"))) {
                await this.foldInto(ours, upstream);
            }
            return upstream;
        }
        if (candidates[0]) {
            return candidates[0];
        }
        this.deps.logger.info(`creating a drafts folder for ${accountId}`);
        return await this.deps.client.createContainer({
            type: "mail-folder",
            parentId: accountId,
            title: "Drafts",
            // No `path`: there is nothing upstream to poll, and the mirror skips a folder without one.
            config: { role: ROLE }
        });
    }

    /**
     * Every draft already in the account, linked once.
     *
     * Bounded by the shape of the tree rather than by a limit: folders, then the conversations in them.
     * It is the one walk this plugin does of everything, it happens once per account ever, and the flag
     * that records it is written last so that a pass that dies halfway runs again rather than leaving
     * half the drafts unlisted.
     */
    async backfill(account: Container, folder: Container): Promise<void> {
        if (configOf(account).draftsIndexed === true) {
            return;
        }
        const drafts: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(account.id)) {
            if (child.type !== "mail-folder" || child.id === folder.id) {
                continue;
            }
            for await (const inFolder of this.deps.client.iterateChildren(child.id)) {
                if (inFolder.type === "mail-draft") {
                    drafts.push(inFolder);
                } else if (inFolder.type === "mail-thread") {
                    for await (const inThread of this.deps.client.iterateChildren(inFolder.id)) {
                        if (inThread.type === "mail-draft") {
                            drafts.push(inThread);
                        }
                    }
                }
            }
        }

        const linked = await this.linkedIn(folder.id);
        for (const draft of drafts) {
            if (!linked.has(draft.id)) {
                await this.createLink(folder, draft.id);
            }
        }
        await this.deps.client.updateContainer(account.id, {
            config: { ...configOf(account), draftsIndexed: true }
        });
        this.deps.logger.info(`indexed ${drafts.length} existing draft(s) in ${account.title}`);
    }

    private async link(draft: Container): Promise<void> {
        const account = await this.accountOf(draft);
        if (!account) {
            return;
        }
        const folder = await this.folderOf(account.id);
        if (!folder || draft.parentId === folder.id) {
            // Written straight into the drafts folder: it is already where it belongs, and a link
            // beside it would list the same unsent mail twice.
            return;
        }
        const linked = await this.linkedIn(folder.id);
        if (!linked.has(draft.id)) {
            await this.createLink(folder, draft.id);
        }
    }

    /** The draft has gone — sent, or thrown away. The row that pointed at it is not a row any more. */
    private async unlink(draft: Container): Promise<void> {
        const account = await this.accountOf(draft);
        const folder = account ? await this.folderOf(account.id) : undefined;
        if (!folder) {
            return;
        }
        for await (const child of this.deps.client.iterateChildren(folder.id)) {
            if (child.type === "link" && child.linkTo === draft.id) {
                await this.deps.client.deleteContainer(child.id);
            }
        }
    }

    /**
     * The conversation's stored row, counted again because a draft in it has appeared or gone.
     *
     * Here rather than in the composer that made the draft: the agent writes drafts too (§8), and so
     * does a second browser, and a row that is only right when a particular window did the writing is
     * a row that is usually wrong. This handler already sees every one of them.
     *
     * Nothing for a draft written straight into a folder — the `Write` button's — because a folder
     * draws its own row from the draft's own config and has no summary to keep.
     */
    private async countInto(draft: Container): Promise<void> {
        if (!draft.parentId) {
            return;
        }
        const thread = await this.deps.client.findContainer(draft.parentId);
        if (thread?.type !== "mail-thread") {
            return;
        }
        const children: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(thread.id)) {
            children.push(child);
        }
        const summary = summarise(children);
        await this.deps.client.updateContainer(thread.id, {
            config: withSummary(thread, summary),
            ...threadDates(summary)
        });
    }

    private async createLink(folder: Container, targetId: string): Promise<void> {
        // No title: a link's title is its target's (§2.3), so a copy taken here would be the subject
        // as it stood before the person finished typing it.
        await this.deps.client.createContainer({
            type: "link",
            parentId: folder.id,
            title: "",
            linkTo: targetId
        });
    }

    private async linkedIn(folderId: string): Promise<Set<string>> {
        const linked = new Set<string>();
        for await (const child of this.deps.client.iterateChildren(folderId)) {
            if (child.type === "link" && child.linkTo) {
                linked.add(child.linkTo);
            }
        }
        return linked;
    }

    /** The account's drafts folder: the server's own when there is one, which is the one kept in sync. */
    private async folderOf(accountId: string): Promise<Container | undefined> {
        let ours: Container | undefined;
        for await (const child of this.deps.client.iterateChildren(accountId)) {
            if (child.type === "mail-folder" && textAt(child, ROLE_KEY) === ROLE) {
                if (textAt(child, "path")) {
                    return child;
                }
                ours ??= child;
            }
        }
        return ours;
    }

    /** The server's drafts mailbox as mirrored, or nothing for an account whose server has none. */
    async upstreamFolder(accountId: string): Promise<Container | undefined> {
        const folder = await this.folderOf(accountId);
        return folder && textAt(folder, "path") ? folder : undefined;
    }

    /** Everything in a drafts folder of ours moved into the server's, and the empty folder removed. */
    private async foldInto(ours: Container, upstream: Container): Promise<void> {
        const children: Container[] = [];
        for await (const child of this.deps.client.iterateChildren(ours.id)) {
            children.push(child);
        }
        this.deps.logger.info(`moving ${children.length} item(s) into the server's drafts folder`);
        for (const child of children) {
            await this.deps.client.moveContainer(child.id, { parentId: upstream.id });
        }
        await this.deps.client.deleteContainer(ours.id);
    }

    /**
     * The account a draft belongs to, walked rather than counted: a draft sits in a conversation, or
     * in a folder when it is a new mail to somebody there is no conversation with yet — and, for a
     * mail mirrored before ADR 0027, one level deeper than it was when the event was emitted.
     */
    async accountOf(from: Container): Promise<Container | undefined> {
        let current: Container | undefined = from;
        for (let step = 0; step < 6 && current; step += 1) {
            if (current.type === "mail-account") {
                return current;
            }
            current = current.parentId ? await this.deps.client.findContainer(current.parentId) : undefined;
        }
        return undefined;
    }
}
