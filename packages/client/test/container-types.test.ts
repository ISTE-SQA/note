import type { ContainerTypeDescriptor } from "@/lib/api";
import type * as ContainerTypesModule from "@/state/container-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

/**
 * The client's copy of the containment rule (§2.3), and the state it is in before it knows anything.
 *
 * The rule itself is two lines; what these are about is the registry underneath it. Both halves read
 * the listing, so an empty listing answers "yes" to everything — and the listing is a fetch, missing
 * for a moment on every cold start and, until this was fixed, for the whole session if that fetch
 * ever failed. The symptom was a publication that could be dropped inside another publication: the
 * sidebar offered it, and the server refused it afterwards with a toast.
 */

const listContainerTypes = vi.fn<() => Promise<ContainerTypeDescriptor[]>>();
const connectionState = ref<"closed" | "open">("closed");

vi.mock("@/state/auth", () => ({
    api: {
        listContainerTypes: () => listContainerTypes()
    }
}));
vi.mock("@/lib/connection", () => ({
    connection: { on: () => () => {}, state: connectionState }
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: () => {}, error: () => {}, info: () => {} } }));

/** The three types these tests need, as the registry hands them over. */
function registry(): ContainerTypeDescriptor[] {
    const base = {
        pluginId: "test",
        icon: "file",
        iconPaths: null,
        requiresConfiguration: false,
        configSchema: null,
        secrets: [],
        offered: true,
        referencable: true,
        copyable: true,
        openCapture: false,
        derived: false,
        deletion: "trash" as const,
        actions: []
    };
    return [
        {
            ...base,
            type: "directory",
            label: "Directory",
            structural: true,
            creatableIn: ["directory"],
            contains: ["*"]
        },
        {
            ...base,
            type: "literature",
            label: "Literature source",
            structural: false,
            creatableIn: ["directory"],
            contains: ["file"]
        },
        {
            ...base,
            type: "file",
            label: "File",
            structural: false,
            creatableIn: ["directory", "literature"],
            contains: []
        }
    ];
}

type ContainerTypes = typeof ContainerTypesModule;

/** A fresh copy of the module: its registry is module-level state, loaded once per shell. */
async function freshModule(): Promise<ContainerTypes> {
    vi.resetModules();
    return import("@/state/container-types");
}

beforeEach(() => {
    listContainerTypes.mockReset();
    connectionState.value = "closed";
});

afterEach(() => {
    vi.useRealTimers();
});

describe("canContain", () => {
    it("refuses every placement while the registry has not landed", async () => {
        listContainerTypes.mockImplementation(() => new Promise(() => {}));
        const types = await freshModule();
        void types.ensureContainerTypesLoaded();

        // Not "unknown, so probably fine": unknown on both ends is the *only* thing an empty listing
        // can say, and it used to mean yes to every drop in the sidebar.
        expect(types.canContain("directory", "document")).toBe(false);
        expect(types.canContain("literature", "literature")).toBe(false);
    });

    it("applies both halves of the rule once it has", async () => {
        listContainerTypes.mockResolvedValue(registry());
        const types = await freshModule();
        await types.ensureContainerTypesLoaded();

        expect(types.canContain("directory", "literature")).toBe(true);
        // The parent's half: a source holds files and nothing else, whatever the child says.
        expect(types.canContain("literature", "file")).toBe(true);
        expect(types.canContain("literature", "literature")).toBe(false);
    });

    it("still lets a container whose plugin is gone be moved", async () => {
        listContainerTypes.mockResolvedValue(registry());
        const types = await freshModule();
        await types.ensureContainerTypesLoaded();

        // A type nobody declares any more: the registry is loaded and simply does not have it. The
        // tree still has to be able to move it, or an uninstalled plugin strands everything it made.
        expect(types.canContain("directory", "mystery")).toBe(true);
    });
});

describe("a derived type", () => {
    /** A mirrored page beside the three ordinary types. */
    function withAMirror(): ContainerTypeDescriptor[] {
        const [directory] = registry();
        return [
            ...registry(),
            {
                ...directory!,
                type: "mediawiki-page",
                label: "Wiki page",
                structural: false,
                derived: true,
                creatableIn: ["mediawiki-site"],
                contains: []
            }
        ];
    }

    it("says so, and says nothing of the kind about a type the person owns", async () => {
        listContainerTypes.mockResolvedValue(withAMirror());
        const types = await freshModule();
        await types.ensureContainerTypesLoaded();

        expect(types.isDerived("mediawiki-page")).toBe(true);
        expect(types.isDerived("directory")).toBe(false);
    });

    /**
     * The direction the wrong answer has to fall in. A container whose plugin is gone, or one asked
     * about before the listing lands, must stay renamable and deletable: a menu item that fails is
     * recoverable, and a tree that has quietly gone read-only tells nobody why.
     */
    it("is not what an unknown type is, nor what one is before the registry lands", async () => {
        listContainerTypes.mockImplementation(() => new Promise(() => {}));
        const types = await freshModule();
        void types.ensureContainerTypesLoaded();

        expect(types.isDerived("mediawiki-page")).toBe(false);
        expect(types.isDerived(undefined)).toBe(false);

        listContainerTypes.mockResolvedValue(withAMirror());
        const loaded = await freshModule();
        await loaded.ensureContainerTypesLoaded();
        expect(loaded.isDerived("a-plugin-nobody-installed")).toBe(false);
    });
});

describe("the registry itself", () => {
    it("keeps trying after a failed first load", async () => {
        vi.useFakeTimers();
        listContainerTypes.mockRejectedValueOnce(new Error("no")).mockResolvedValue(registry());
        const types = await freshModule();

        await types.ensureContainerTypesLoaded();
        expect(types.canContain("directory", "literature")).toBe(false);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(listContainerTypes).toHaveBeenCalledTimes(2);
        expect(types.canContain("directory", "literature")).toBe(true);
    });

    it("loads when the socket first opens, not only when it comes back", async () => {
        listContainerTypes.mockRejectedValueOnce(new Error("no")).mockResolvedValue(registry());
        const types = await freshModule();
        await types.ensureContainerTypesLoaded();
        expect(types.canContain("directory", "literature")).toBe(false);

        // The gate here used to be "only if we have loaded once", which skipped the one session that
        // needed it.
        connectionState.value = "open";
        await vi.waitFor(() => expect(types.canContain("directory", "literature")).toBe(true));
    });
});

describe("search capture", () => {
    /**
     * Which ancestor a search hit opens (ADR 0060). The walk is `captureFor` in
     * `components/search/navigate.ts`; what these hold is the rule it walks by, because that rule is
     * the whole decision and it is one line of code either way round.
     */
    function capturing(type: string): ContainerTypeDescriptor {
        return { ...registry()[0]!, type, label: type, openCapture: true };
    }

    it("reads the flag off the type, and defaults to not capturing", async () => {
        listContainerTypes.mockResolvedValue([...registry(), capturing("chat-server")]);
        const types = await freshModule();
        await types.ensureContainerTypesLoaded();

        expect(types.capturesOpen("chat-server")).toBe(true);
        expect(types.capturesOpen("document")).toBe(false);
        // A type nobody has heard of captures nothing, which is the same answer an empty registry
        // gives — and the safe one, since it means the hit opens itself.
        expect(types.capturesOpen("nothing-of-the-sort")).toBe(false);
        expect(types.capturesOpen(undefined)).toBe(false);
    });

    it("takes the outermost claim, not the nearest", async () => {
        // A message's ancestry is root / server / group / channel. If both the server and the channel
        // claimed capture, the nearest would give the channel — and a channel is not a smaller
        // RocketChat, it is a room in this one.
        listContainerTypes.mockResolvedValue([...registry(), capturing("chat-server"), capturing("chat-channel")]);
        const types = await freshModule();
        await types.ensureContainerTypesLoaded();

        const path = [
            { id: "root", type: "directory" },
            { id: "server", type: "chat-server" },
            { id: "group", type: "directory" },
            { id: "channel", type: "chat-channel" }
        ];
        // Root first, so the first match down the list is the outermost one.
        expect(path.find((entry) => types.capturesOpen(entry.type))?.id).toBe("server");
    });

    it("finds nothing when no ancestor claims it, so the hit opens itself", async () => {
        listContainerTypes.mockResolvedValue(registry());
        const types = await freshModule();
        await types.ensureContainerTypesLoaded();

        const path = [
            { id: "root", type: "directory" },
            { id: "folder", type: "directory" }
        ];
        expect(path.find((entry) => types.capturesOpen(entry.type))).toBeUndefined();
    });
});
