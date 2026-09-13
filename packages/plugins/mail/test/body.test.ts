// @vitest-environment jsdom
/* eslint-disable vue/one-component-per-file -- stand-ins for the components MailBody imports */
import { LoroDoc } from "loro-crdt";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";

/**
 * A message's body arriving after the message.
 *
 * The mirror creates a mail and then writes its body into the document, and the thread opens a new
 * unseen mail on the create. Read once, a plain-text mail with no HTML and no files — nothing else
 * that would make the view load again — stayed blank for as long as it was open.
 */

vi.mock("@note/editor-document", () => ({
    CONTENT: "content",
    EmbedHost: defineComponent({ render: () => null }),
    MarkdownView: defineComponent({
        props: { source: { type: String, default: "" } },
        setup: (props) => () => h("div", { class: "markdown" }, props.source)
    }),
    exportSources: async () => new Map()
}));
vi.mock("@note/ui/button", () => ({ Button: defineComponent({ render: () => null }) }));
vi.mock("../src/components/MailHtmlView.vue", () => ({ default: defineComponent({ render: () => null }) }));
vi.mock("../src/lib/drag", () => ({ startMailDrag: () => {} }));
vi.mock("../src/lib/invitation", () => ({
    addToCalendar: async () => undefined,
    applyResponse: async () => undefined,
    detectEvent: async () => undefined,
    invitationAttachments: () => []
}));

const { default: MailBody } = await import("../src/components/MailBody.vue");

let app: App | undefined;

afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = "";
});

async function settle(): Promise<void> {
    for (let turn = 0; turn < 6; turn += 1) {
        await Promise.resolve();
        await nextTick();
    }
}

function show(doc: LoroDoc): void {
    const container = { id: "m1", type: "mail-message", parentId: "t1", config: {} };
    const ctx = {
        containerId: "t1",
        document: async () => ({ containerId: "m1", doc, ready: Promise.resolve(), onRemoteUpdate: () => () => {} }),
        containers: { children: async () => ({ items: [], nextCursor: null }), onChanged: () => () => {} },
        ui: { embed: async () => () => {} },
        blobs: {},
        log: { debug: () => {} }
    };
    const host = document.createElement("div");
    document.body.append(host);
    app = createApp(() => h(MailBody, { ctx, container, info: {} } as never));
    app.mount(host);
}

describe("a mail whose body lands after it was opened", () => {
    it("shows the body once it is written", async () => {
        const doc = new LoroDoc();
        show(doc);
        await settle();
        expect(document.querySelector(".markdown")?.textContent).toBe("");

        // The mirror's `writeContent`, arriving as a document update and not as a container change.
        doc.getText("content").insert(0, "Hello, this is the mail.");
        doc.commit();
        await settle();

        expect(document.querySelector(".markdown")?.textContent).toBe("Hello, this is the mail.");
    });
});
