import plugin from "../src/index";
import type { Container } from "@note/protocol";
import { describe, expect, it } from "vitest";

/**
 * A picture pasted into a page is drawn as a picture; everything else this type holds is drawn as a
 * file in a card (`ContainerTypeImpl.embedShape`).
 *
 * Both halves of that sentence are conditions, and each of them is a different kind of question. What
 * the container *holds* is the type's own business and is read off the config here. Where it is
 * *filed* is the host's — the shell works it out from the page the embed is being drawn on — and this
 * plugin only has to take the answer seriously, which is what these cases are about.
 */

const file = plugin.containerTypes[0]!;

function container(config: Record<string, unknown> | null): Container {
    return {
        id: "01a0c115-c3ad-7eaa-b16b-97cd0ed5a648",
        type: "file",
        pluginId: "dev.note.file",
        parentId: "the-page",
        sortKey: "a",
        title: "Pasted image.png",
        icon: null,
        color: null,
        ownerId: "me",
        config,
        linkTo: null,
        hasChildren: false,
        permission: "admin",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        deletedAt: null
    } as Container;
}

function upload(contentType: string): Record<string, unknown> {
    return { blobId: "blob", filename: "shot.png", contentType, size: 1024, width: 320, height: 180 };
}

describe("how a file is framed where it is embedded", () => {
    it("is a bare picture, at its own size, when it was pasted into the page it is on", () => {
        expect(file.embedShape?.({ container: container(upload("image/png")), contained: true })).toEqual({
            chrome: "none",
            size: "natural",
            keepsAspect: true
        });
    });

    it("says nothing about the same picture embedded somewhere else, so the card explains where it lives", () => {
        expect(file.embedShape?.({ container: container(upload("image/png")), contained: false })).toBeUndefined();
    });

    it("says nothing about a PDF, which has pages rather than proportions", () => {
        expect(file.embedShape?.({ container: container(upload("application/pdf")), contained: true })).toBeUndefined();
    });

    it("says nothing about a spreadsheet, which is drawn as a typed card and has no picture at all", () => {
        const config = upload("application/vnd.ms-excel");
        expect(file.embedShape?.({ container: container(config), contained: true })).toBeUndefined();
    });

    /**
     * A container with nothing uploaded into it yet is the drop zone, and a drop zone with no frame
     * around it is a dashed rectangle floating in a page with nothing to say it is a file.
     */
    it("says nothing about a file nobody has uploaded into yet", () => {
        expect(file.embedShape?.({ container: container(null), contained: true })).toBeUndefined();
    });
});
