import type { JobControl } from "@note/plugin-sdk-server";
import { configOf, type Container } from "@note/protocol";
import type { MirrorDeps } from "../mirror.js";
import type { WikiFileInfo, WikiSource } from "../source.js";

/**
 * A site's uploads, mirrored once each under its `Media` drawer: the one part of the mirror that
 * carries state of its own for the length of a pass (what is resolved, what `Media` holds), which is
 * why it is a class in a module of its own.
 */

/**
 * The site's files, for the length of one pass or one job.
 *
 * **A file on a wiki is not part of a page.** It lives in the `File:` namespace with a page of its
 * own, and any number of articles embed the same upload — so the mirror keeps one container per file
 * under the site's `Media`, and a page's text *embeds* it. Putting it under whichever article was
 * fetched first would put the same bytes in the tree twice and describe the wiki wrongly.
 *
 * Everything here is lazy. A wiki with no pictures never grows a `Media` row, the file list is read
 * once and only if something asks for a file, and a name resolved for one page is not looked up again
 * for the next. The hash is the skip after that: a page edited upstream re-fetches its text, and its
 * pictures only if MediaWiki says the bytes moved.
 *
 * Marked **safe**, unlike a mail attachment (§3.4). Nobody chose to receive a mail; somebody
 * deliberately pointed Note at this wiki, and everything on it is content they asked for.
 */
export class WikiFiles {
    /** Name → container id, for names already dealt with this pass. */
    private readonly resolved = new Map<string, string>();
    /** What is in `Media` already, read on first use. */
    private existing?: Map<string, Container>;
    /** How many uploads this pass actually pulled down, for a bulk job's closing message. */
    downloaded = 0;

    constructor(
        private readonly deps: MirrorDeps,
        private readonly siteId: string,
        private readonly source: WikiSource,
        private media: Container | undefined,
        /** Present during a bulk fetch: bytes are the expensive half, so they are paced too. */
        private readonly job?: JobControl
    ) {}

    /** The container id for each of `names` that is (now) mirrored; a name that could not be is left out. */
    async idsFor(names: string[]): Promise<Map<string, string>> {
        const wanted = names.filter((name) => !this.resolved.has(name));
        if (wanted.length > 0) {
            let files: WikiFileInfo[] = [];
            try {
                await this.job?.pace();
                files = await this.source.listFiles(wanted);
            } catch (error) {
                // A page whose pictures could not be looked up is still a page: the embeds fall back
                // to links to the wiki, which is what a reader got before any of this existed.
                this.deps.logger.warn("could not look up wiki files", error);
            }
            for (const file of files) {
                try {
                    this.resolved.set(file.name, await this.store(file));
                } catch (error) {
                    this.deps.logger.warn(`could not mirror ${file.name}`, error);
                }
            }
        }
        return new Map(
            names.flatMap((name) => {
                const id = this.resolved.get(name);
                return id ? [[name, id] as [string, string]] : [];
            })
        );
    }

    private async store(file: WikiFileInfo): Promise<string> {
        const existing = await this.children();
        const found = existing.get(file.name);
        if (found && configOf(found).sha1 === file.sha1) {
            return found.id;
        }
        const container =
            found ??
            (await this.deps.client.createContainer({
                type: "file",
                parentId: await this.mediaId(),
                title: file.name,
                icon: "image"
            }));
        await this.job?.pace();
        const bytes = await this.source.downloadFile(file);
        this.downloaded += 1;
        const blob = await this.deps.client.uploadBlob(container.id, bytes, {
            contentType: file.contentType,
            safety: "safe"
        });
        await this.deps.client.updateContainer(container.id, {
            title: file.name,
            /**
             * When the wiki says this file was uploaded (ADR 0184), and not when we fetched it.
             *
             * `imageinfo` answers with the timestamp of the **current** version, so a picture
             * re-uploaded in 2024 is dated 2024 even if it first appeared in 2019 — the same
             * approximation a page carries until its first revision is asked for, and the same
             * reason: the older date is another request per file, and these are already the
             * expensive part of a pass. Written on every store because a re-upload is exactly
             * what moves it.
             */
            ...(file.uploadedAt ? { sourceUpdatedAt: file.uploadedAt } : {}),
            ...(file.uploadedAt && !container.sourceCreatedAt ? { sourceCreatedAt: file.uploadedAt } : {}),
            config: {
                ...configOf(container),
                blobId: blob.id,
                filename: file.name,
                contentType: file.contentType,
                size: bytes.byteLength,
                // The dimensions are the file plugin's, and they are here because a viewer that knows
                // them can hold the picture's shape open while the bytes arrive instead of jumping.
                ...(file.width && file.height ? { width: file.width, height: file.height } : {}),
                // What this container mirrors, and at which version. Both are ours, not the file
                // plugin's, which is why they are named for the wiki.
                wikiFile: file.name,
                sha1: file.sha1
            }
        });
        existing.set(file.name, container);
        return container.id;
    }

    private async mediaId(): Promise<string> {
        this.media ??= await this.deps.client.createContainer({
            type: "mediawiki-media",
            parentId: this.siteId,
            title: "Media",
            icon: "image"
        });
        return this.media.id;
    }

    private async children(): Promise<Map<string, Container>> {
        if (this.existing) {
            return this.existing;
        }
        this.existing = new Map();
        if (this.media) {
            for await (const child of this.deps.client.iterateChildren(this.media.id)) {
                const name = configOf(child).wikiFile;
                this.existing.set(typeof name === "string" ? name : child.title, child);
            }
        }
        return this.existing;
    }
}
