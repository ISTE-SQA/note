import type { LoroDoc, LoroText } from "loro-crdt";

/**
 * `hylimo@1`: what a diagram's bytes mean.
 *
 * One Loro text container named `source`, holding SyncScript. That is the whole layout, and it is
 * the whole diagram — HyLiMo has no model file beside the program, which is what makes dragging a
 * box and editing a line the same edit (see `manifest.ts` for why this is not `document@1`).
 *
 * Read by three things that must agree: the editor in the browser, the sprotty canvas next to it,
 * and this plugin's service, which projects the source as the container's text without a browser.
 * It lives here so that they cannot each have their own idea of where the text is.
 */

/** The name of the text container. Part of the schema, so changing it is a new schema version. */
export const sourceContainer = "source";

/** The diagram's source, as the CRDT text it is edited in. */
export function sourceText(doc: LoroDoc): LoroText {
    return doc.getText(sourceContainer);
}

/** The diagram's source, as a string. */
export function readSource(doc: LoroDoc): string {
    return sourceText(doc).toString();
}

/**
 * Replaces the source, as an edit rather than as an opinion.
 *
 * The whole text is swapped, because "replaces" is what the caller asked for, but it is still done
 * as a delete and an insert on the CRDT: somebody with the diagram open sees it change under them
 * rather than being disconnected, and the version vector goes forward instead of forking.
 */
export function writeSource(doc: LoroDoc, source: string): void {
    const text = sourceText(doc);
    const length = text.length;
    if (length > 0) {
        text.delete(0, length);
    }
    if (source.length > 0) {
        text.insert(0, source);
    }
}

/**
 * What a new diagram is offered, by name.
 *
 * A blank SyncScript file is a legal program that draws nothing, so an empty diagram is an empty
 * pane with no error and no hint — the worst first screen a language can have. These are the shapes
 * HyLiMo's own documentation opens with, offered as buttons rather than written into the document
 * on creation: two people opening a new diagram at the same moment would otherwise each seed it, and
 * the CRDT would faithfully keep both.
 */
export const starters: readonly { id: string; label: string; source: string }[] = [
    {
        id: "class",
        label: "Class diagram",
        source: [
            "classDiagram {",
            '    Person = class("Person") {',
            "        public {",
            "            name : string",
            "            greet(other : Person)",
            "        }",
            "    }",
            "}",
            ""
        ].join("\n")
    },
    {
        id: "sequence",
        label: "Sequence diagram",
        source: [
            "sequenceDiagram {",
            '    user = actor("User")',
            '    shop = participant("Shop")',
            "",
            "    activate(user)",
            "    activate(shop)",
            "    user --> shop with {",
            '        label("checkout()", 0.5)',
            "    }",
            "    shop --> user with {",
            '        label("confirmation", 0.5)',
            "    }",
            "}",
            ""
        ].join("\n")
    },
    {
        id: "component",
        label: "Component diagram",
        source: [
            "componentDiagram {",
            '    frontend = component("Frontend") {',
            '        provides("UI")',
            "    }",
            '    backend = component("Backend") {',
            '        provides("API")',
            "    }",
            "",
            "    frontend --> backend",
            "}",
            ""
        ].join("\n")
    },
    {
        id: "usecase",
        label: "Use case diagram",
        source: [
            "useCaseDiagram {",
            '    actor("Customer") layout {',
            "        pos = apos(0, 150)",
            "    }",
            "",
            '    subject("Online shop") {',
            '        useCase("Browse catalogue")',
            '        useCase("Check out") layout {',
            "            pos = apos(0, 250)",
            "        }",
            "    } layout {",
            "        pos = apos(400, 0)",
            "    }",
            "",
            "    // Elements are referred to by name, in backticks where the name has a space in it.",
            "    Customer -- `Browse catalogue`",
            "    Customer -- `Check out`",
            "}",
            ""
        ].join("\n")
    },
    {
        id: "activity",
        label: "Activity diagram",
        source: [
            "activityDiagram {",
            '    begin = start("Order received")',
            '    check = action("Check stock")',
            '    finish = end("Done")',
            "",
            "    begin --> check",
            "    check --> finish",
            "}",
            ""
        ].join("\n")
    },
    {
        id: "deployment",
        label: "Deployment diagram",
        source: [
            "deploymentDiagram {",
            '    app = device("appHost", "ApplicationHost") {',
            '        executionEnvironment("JVM") {',
            '            artifact("shop.war")',
            "        }",
            "    }",
            '    db = device("dbHost", "DatabaseHost") {',
            '        artifact("schema.sql")',
            "    } layout {",
            "        pos = apos(400, 0)",
            "    }",
            "",
            "    app --> db",
            "}",
            ""
        ].join("\n")
    },
    {
        id: "blank",
        label: "Empty diagram",
        source: ["umlDiagram {", "    // Add elements here, or drag them out of the toolbox.", "}", ""].join("\n")
    }
];
