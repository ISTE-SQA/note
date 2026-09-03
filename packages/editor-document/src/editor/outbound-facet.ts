import { Facet } from "@codemirror/state";
import type { ExportOffer } from "@note/protocol";

/**
 * **This editor is a composer**: what is written in it is going to leave the product, and every embed
 * in it will be exported on the way out (§7.6, §5.2).
 *
 * A facet rather than a constructor argument, because the thing that needs it is a button inside a
 * widget and a widget's identity is its `eq`. Threading a configuration object through `EmbedWidget`
 * would either be compared — and rebuild every card whenever the object was recreated, tearing down
 * and remounting each embedded container — or not compared, which is a field that lies about what the
 * widget is. A facet is editor state, read at the moment the menu opens, and neither.
 *
 * Absent — the ordinary case, and every document in the product — means the ⋯ menu has no format
 * group. That is not a simplification: a page is not going anywhere, so "send this one as…" is a
 * question with no answer, and offering it would be offering a setting that does nothing.
 */
export interface OutboundConfig {
    /**
     * What the destination accepts, best first. `image/*` and `*\/*` are allowed, and mean what they
     * do in an `Accept` header.
     */
    accepts: readonly string[];
    /**
     * What the destination refuses despite `accepts` — RocketChat takes pictures and refuses
     * `image/svg+xml`. The ⋯ menu must not offer a format the send would then decline to use.
     */
    rejects?: readonly string[];
    /**
     * What one container can be turned into, best first — `ctx.exports.formatsFor`, passed in.
     *
     * Passed rather than imported because this package is the editor core: it is used by the shell,
     * by plugins and by the render service, and it has no platform handle of its own. The composer
     * that mounts the editor has one.
     */
    formatsFor(containerId: string): Promise<ExportOffer[]>;
}

export const outboundConfig = Facet.define<OutboundConfig, OutboundConfig | undefined>({
    combine: (values) => values[0]
});
