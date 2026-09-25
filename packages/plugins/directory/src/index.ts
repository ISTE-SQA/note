import { DOCUMENT_CONTENT, type ContainerTypeImpl, type NotePlugin, type SharedContent } from "@note/plugin-api";
import type { ContainerContext, ShareResult } from "@note/plugin-api";
import type { Component } from "vue";
import { manifest } from "../manifest";
import DirectoryView from "./views/DirectoryView.vue";
import { createChildDirectory, loadChildren } from "./lib/children";
import "./style.css";

/**
 * The directory container type (Note.md §7.3, D8): a plain container of containers and the tree's
 * structural type. Everything it needs arrives through `ContainerContext`; the module imports the
 * plugin API for types only, plus Vue, which the build rewrites to the shell's instance
 * (docs/adr/0004) — this bundle must never carry a Vue of its own.
 */
const directory: ContainerTypeImpl = {
    type: "directory",

    /**
     * The same listing in both modes: a directory quoted inside another container, and a directory
     * opened as a pane of its own. `structural` is about the *row* — a single click expands it — and
     * not about whether there is anything to look at, which there is: what is in here.
     */
    render(): Component {
        return DirectoryView;
    },

    // No `children` implementation: a directory's children are real containers the platform already
    // knows about, so the sidebar reads them from SQL. That hook is for types whose children are
    // virtual or paged from somewhere else — mail folders, chat channels.

    /**
     * The honest projection of a directory is what it contains: one title per line, in tree order.
     * There is nothing else to say about it — the structure *is* the content — and the agent asking
     * "what is in here" gets exactly the list the screen shows (Note.md §5).
     */
    async toText(ctx) {
        const children = await loadChildren(ctx);
        return children.map((child) => child.title.trim() || "Untitled").join("\n");
    },

    acceptShare: saveShared,

    actions: [
        {
            id: "directory.newDirectory",
            label: "New directory",
            icon: "folder-plus",
            requires: "edit",
            async run(ctx) {
                const created = await createChildDirectory(ctx);
                if (created) {
                    ctx.ui.open(created.id, { permanent: true });
                }
            }
        }
    ]
};

/**
 * Something shared from another app, saved in this directory: each file as a file container, and the
 * text — a link, a quote, a note to self — as a new page titled by the sharing app's subject or by its
 * own first line. Opens the page if one was made, and the directory otherwise.
 */
async function saveShared(content: SharedContent, ctx: ContainerContext): Promise<ShareResult> {
    const into = ctx.containerId;
    if (content.files.length > 0) {
        const capability = await ctx.capabilities.get("file.create");
        if (!capability) {
            throw new Error("No installed plugin can store a file.");
        }
        for (const file of content.files) {
            await capability.invoke({
                containerId: into,
                parentId: into,
                name: file.name,
                type: file.type,
                bytes: file
            });
        }
    }
    const text = content.text.trim();
    if (!text) {
        return { open: into };
    }
    const firstLine = text
        .split("\n", 1)[0]!
        .replace(/^#+\s*/, "")
        .trim();
    const title = (content.subject?.trim() || firstLine || "Shared").slice(0, 80);
    const page = await ctx.containers.create({ type: "document", parentId: into, title });
    const handle = await ctx.document(page.id);
    await handle.ready;
    handle.doc.getText(DOCUMENT_CONTENT).insert(0, `${text}\n`);
    handle.doc.commit();
    return { open: page.id };
}

const plugin: NotePlugin = {
    // Taken from the manifest rather than repeated: the loader refuses a plugin whose module id and
    // manifest id disagree, and this is the one place the two could drift.
    id: manifest.id,
    containerTypes: [directory]
};

export default plugin;
