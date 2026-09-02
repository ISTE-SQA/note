import type { ContainerTypeImpl, NotePlugin } from "@note/plugin-api";
import { h, type Component } from "vue";
import { manifest } from "../manifest";

/**
 * One container type that draws one line, so that "this plugin is enabled" is a thing a test can see
 * on the screen and "this plugin is disabled" is the shell's own sentence about a type nobody
 * provides. See `manifest.ts` for why it is a plugin of its own rather than a type on the probe.
 *
 * Rendered with `h` rather than a single-file component on purpose: an SFC would pull the Vue plugin
 * into this build for one element, and the fixture is more useful the less there is of it to go
 * wrong. If this renders, the manifest, the asset proxy and the shadow-root mount all worked.
 */
const disposable: ContainerTypeImpl = {
    type: "disposable",

    render(): Component {
        return {
            setup() {
                return () =>
                    h(
                        "p",
                        { "data-testid": "disposable-body", style: "padding:1rem;font:14px system-ui" },
                        "This fixture exists to be disabled."
                    );
            }
        };
    },

    /** §5 asks every type for a text projection, fixture or not. */
    async toText(ctx): Promise<string> {
        return `Disposable fixture: ${ctx.container.value.title.trim() || "Untitled"}`;
    }
};

const plugin: NotePlugin = {
    // From the manifest, not repeated: the loader refuses a plugin whose module and manifest disagree.
    id: manifest.id,
    containerTypes: [disposable]
};

export default plugin;
