import type * as Uploads from "@/components/sidebar/uploads";
import type { Container } from "@note/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reactive, ref } from "vue";

/**
 * Files dropped from the desktop onto the sidebar (`components/sidebar/uploads.ts`).
 *
 * What these pin down is the choosing: which dropped file becomes which type, what a folder becomes,
 * where a drop on a row that holds no files lands, and that the whole drop is one step to take back.
 * The plugins, the platform and the upload itself are stand-ins that record what they were asked.
 */

/** Which child types each parent type takes — the containment rule, cut down to these tests. */
const contains: Record<string, string[]> = {
    directory: ["directory", "file", "document", "hylimo", "excalidraw"],
    document: ["file", "document", "hylimo", "excalidraw"],
    excalidraw: []
};

const containersById = reactive(new Map<string, Container>());
const created: { parentId: string; type: string; title: string }[] = [];
const imported: { id: string; type: string; name: string }[] = [];
const uploaded: { parentId: string; name: string }[] = [];
const recorded: { label: string; rows: { id: string; title: string }[] }[] = [];
let failImport = false;
let nextId = 0;

vi.mock("@/lib/logger", () => ({ logger: { warn: () => {}, info: () => {}, error: () => {} } }));
vi.mock("vue-sonner", () => {
    const toast = Object.assign(() => "t", {
        loading: () => "t",
        dismiss: () => {},
        error: vi.fn(),
        success: () => {}
    });
    return { toast };
});
vi.mock("@/state/drag", () => ({ dragging: ref(false) }));
vi.mock("@/state/confirm", () => ({ requestConfirmation: vi.fn(async () => true) }));
vi.mock("@/state/container-types", () => ({
    canContain: (parent: string | undefined, child: string | undefined) =>
        (contains[parent ?? ""] ?? []).includes(child ?? "")
}));
vi.mock("@/state/auth", () => ({
    api: {
        createContainer: vi.fn(async (input: { parentId: string; type: string; title: string }) => {
            created.push(input);
            return row(`made-${(nextId += 1)}`, input.type, input.parentId, input.title);
        }),
        deleteContainer: vi.fn(async () => undefined)
    }
}));
vi.mock("@/state/containers", () => ({
    containersById,
    expanded: new Set<string>(),
    ensureContainer: async (id: string) => containersById.get(id)!,
    placeWritten: (created: Container) => containersById.set(created.id, created),
    recordAdded: vi.fn(async (label: string, rows: { id: string; title: string }[]) => {
        recorded.push({ label, rows: [...rows] });
    }),
    select: () => {},
    toggleExpanded: () => {}
}));
vi.mock("@/state/plugins", () => ({
    importingTypes: async () => [
        { type: "document", extensions: [".md", ".markdown", ".txt"] },
        { type: "hylimo", extensions: [".hyl", ".hylimo"] },
        { type: "excalidraw", extensions: [".excalidraw"] }
    ],
    importInto: vi.fn(async (id: string, type: string, file: File) => {
        if (failImport) {
            throw new Error("not a scene");
        }
        imported.push({ id, type, name: file.name });
    }),
    shellCapabilities: {
        get: async () => ({
            name: "file.create",
            providerId: "file",
            invoke: async (args: { parentId: string; name: string }) => {
                uploaded.push({ parentId: args.parentId, name: args.name });
                return { containerId: `file-${(nextId += 1)}` };
            }
        })
    }
}));

function row(id: string, type: string, parentId: string | null, title = id, extra: Partial<Container> = {}): Container {
    return { id, type, parentId, title, permission: "admin", linkTo: null, ...extra } as Container;
}

const file = (name: string, text = "x"): File => new File([text], name);

let uploads: typeof Uploads;

beforeEach(async () => {
    containersById.clear();
    created.length = 0;
    imported.length = 0;
    uploaded.length = 0;
    recorded.length = 0;
    failImport = false;
    nextId = 0;
    containersById.set("home", row("home", "directory", null));
    uploads = await import("@/components/sidebar/uploads");
});

describe("which type a dropped file becomes", () => {
    const importers = [
        { type: "document", extensions: [".md", ".txt"] },
        { type: "excalidraw", extensions: [".excalidraw"] },
        { type: "picture", extensions: [".excalidraw.png"] }
    ];

    it("goes by extension, whatever the case", () => {
        expect(uploads.importerFor("Notes.MD", "directory", importers)).toEqual({ type: "document", extension: ".md" });
        expect(uploads.importerFor("report.pdf", "directory", importers)).toBeUndefined();
    });

    it("prefers the longest extension that claims the name", () => {
        contains.directory!.push("picture");
        expect(uploads.importerFor("board.excalidraw.png", "directory", importers)?.type).toBe("picture");
        contains.directory!.pop();
    });

    it("is a file where the type may not go, and for a dotfile with no name", () => {
        expect(uploads.importerFor("board.excalidraw", "excalidraw", importers)).toBeUndefined();
        expect(uploads.importerFor(".md", "directory", importers)).toBeUndefined();
    });
});

describe("where a file drop on a row lands", () => {
    it("in a row that holds files, and beside one that does not", () => {
        const folder = row("folder", "directory", "home");
        const drawing = row("drawing", "excalidraw", "folder");
        containersById.set("folder", folder);
        containersById.set("drawing", drawing);
        expect(uploads.fileTargetFor(folder)).toBe("folder");
        expect(uploads.fileTargetFor(drawing)).toBe("folder");
    });

    it("beside a link, and nowhere in something only readable", () => {
        const folder = row("folder", "directory", "home");
        containersById.set("folder", folder);
        expect(uploads.fileTargetFor(row("link", "directory", "folder", "l", { linkTo: "elsewhere" }))).toBe("folder");
        expect(uploads.fileTargetFor(row("shared", "directory", null, "s", { permission: "view" }))).toBeUndefined();
    });
});

describe("dropping files", () => {
    it("makes pages, diagrams and drawings of what they can read, and files of the rest", async () => {
        await uploads.addDropped("home", [
            { kind: "file", file: file("Plan.md") },
            { kind: "file", file: file("flow.hyl") },
            { kind: "file", file: file("board.excalidraw") },
            { kind: "file", file: file("paper.pdf") }
        ]);
        expect(created).toEqual([
            { parentId: "home", type: "document", title: "Plan" },
            { parentId: "home", type: "hylimo", title: "flow" },
            { parentId: "home", type: "excalidraw", title: "board" }
        ]);
        expect(imported.map((entry) => entry.type)).toEqual(["document", "hylimo", "excalidraw"]);
        expect(uploaded).toEqual([{ parentId: "home", name: "paper.pdf" }]);
        // One step, naming all four.
        expect(recorded).toHaveLength(1);
        expect(recorded[0]!.label).toBe("Added 4 items");
        expect(recorded[0]!.rows).toHaveLength(4);
    });

    it("keeps a file its type could not read as a file, and takes the empty container away", async () => {
        const { api } = await import("@/state/auth");
        failImport = true;
        await uploads.addDropped("home", [{ kind: "file", file: file("broken.excalidraw") }]);
        expect(api.deleteContainer).toHaveBeenCalledWith("made-1");
        expect(uploaded).toEqual([{ parentId: "home", name: "broken.excalidraw" }]);
        expect(recorded[0]!.rows).toEqual([{ id: "file-2", title: "broken.excalidraw" }]);
    });

    it("makes a folder a directory, with what is in it inside, and names only the folder to undo", async () => {
        await uploads.addDropped("home", [
            {
                kind: "folder",
                name: "Vault",
                children: [
                    { kind: "file", file: file("a.md") },
                    { kind: "folder", name: "img", children: [{ kind: "file", file: file("p.png") }] }
                ]
            }
        ]);
        expect(created).toEqual([
            { parentId: "home", type: "directory", title: "Vault" },
            { parentId: "made-1", type: "document", title: "a" },
            { parentId: "made-1", type: "directory", title: "img" }
        ]);
        expect(uploaded).toEqual([{ parentId: "made-3", name: "p.png" }]);
        expect(recorded[0]).toEqual({ label: "Added “Vault”", rows: [{ id: "made-1", title: "Vault" }] });
    });

    it("puts what is in a folder straight into a place that takes no directories", async () => {
        contains.document = ["file", "document"];
        containersById.set("page", row("page", "document", "home"));
        await uploads.addDropped("page", [
            { kind: "folder", name: "Scans", children: [{ kind: "file", file: file("s1.png") }] }
        ]);
        expect(created).toEqual([]);
        expect(uploaded).toEqual([{ parentId: "page", name: "s1.png" }]);
        expect(recorded[0]!.rows).toEqual([{ id: "file-1", title: "s1.png" }]);
        contains.document = ["file", "document", "hylimo", "excalidraw"];
    });

    it("asks before a drop of more than two hundred files, and does nothing on a no", async () => {
        const { requestConfirmation } = await import("@/state/confirm");
        vi.mocked(requestConfirmation).mockResolvedValueOnce(false);
        const many = Array.from({ length: 201 }, (_, index) => ({ kind: "file" as const, file: file(`${index}.bin`) }));
        await uploads.addDropped("home", [{ kind: "folder", name: "Everything", children: many }]);
        expect(requestConfirmation).toHaveBeenCalled();
        expect(created).toEqual([]);
        expect(uploaded).toEqual([]);
    });
});

describe("reading a drop", () => {
    /** Just enough of the entry API for `walk`: a file entry, and a directory whose reader pages. */
    function fileEntry(name: string): FileSystemFileEntry {
        return {
            name,
            isFile: true,
            isDirectory: false,
            file: (resolve: (file: File) => void) => resolve(file(name))
        } as unknown as FileSystemFileEntry;
    }
    function dirEntry(name: string, children: FileSystemEntry[]): FileSystemDirectoryEntry {
        return {
            name,
            isFile: false,
            isDirectory: true,
            createReader: () => {
                // Two at a time, the way Chromium pages a hundred.
                let at = 0;
                return {
                    readEntries: (resolve: (entries: FileSystemEntry[]) => void) => {
                        resolve(children.slice(at, at + 2));
                        at += 2;
                    }
                };
            }
        } as unknown as FileSystemDirectoryEntry;
    }
    function transfer(entries: (FileSystemEntry | null)[], files: File[] = []): DataTransfer {
        return {
            items: entries.map((entry) => ({ kind: "file", webkitGetAsEntry: () => entry })),
            files
        } as unknown as DataTransfer;
    }

    it("walks folders to the end, in name order, and leaves hidden entries inside them behind", async () => {
        const dropped = await uploads.readDrop(
            transfer([
                dirEntry("Vault", [
                    fileEntry("10 later.md"),
                    dirEntry(".obsidian", [fileEntry("app.json")]),
                    fileEntry("2 sooner.md"),
                    fileEntry(".DS_Store"),
                    fileEntry("1 first.md")
                ]),
                fileEntry(".env")
            ])
        );
        expect(dropped).toHaveLength(2);
        const vault = dropped[0]!;
        expect(
            vault.kind === "folder" && vault.children.map((child) => child.kind === "file" && child.file.name)
        ).toEqual(["1 first.md", "2 sooner.md", "10 later.md"]);
        // Dragged on its own, a dotfile is one somebody chose.
        expect(dropped[1]!.kind === "file" && dropped[1]!.file.name).toBe(".env");
    });

    it("takes the flat file list where entries are not to be had", async () => {
        const dropped = await uploads.readDrop(transfer([null], [file("a.md")]));
        expect(dropped).toEqual([{ kind: "file", file: expect.any(File) }]);
    });
});
