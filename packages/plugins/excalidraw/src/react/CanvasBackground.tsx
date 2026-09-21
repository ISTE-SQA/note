import { CANVAS_PICKS, TRANSPARENT } from "../lib/scene.js";
import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useState, type CSSProperties, type JSX } from "react";

/**
 * The canvas colour, in the main menu — this plugin's own, in place of `ChangeCanvasBackground`.
 *
 * Excalidraw's version of this control offers five colours: white, and four papers within nine per
 * cent of white. That works on excalidraw.com, whose canvas is white to begin with. Here it does not,
 * for two reasons that compound:
 *
 * 1. The default is `transparent` — the pane's own surface, so a drawing is the colour of the product
 *    around it — and every one of those five is within a hair of the light theme's surface anyway.
 * 2. In the dark theme Excalidraw inverts the canvas (`invert(0.93) hue-rotate(180deg)`) rather than
 *    drawing dark. A colour nine per cent off white inverts to a colour nine per cent off black, so
 *    all five arrive at the same near-black, and the swatches themselves — which carry the same filter
 *    — become five identical dark squares. Picking one looks like a button that does nothing.
 *
 * So the picks here are tints with enough colour left in them to survive the inversion, and the first
 * of them is the transparent default, which is the one thing Excalidraw's row cannot express. Anything
 * else is still reachable: the trailing swatch is a colour input.
 */
export function CanvasBackground({ api }: { api: ExcalidrawImperativeAPI | undefined }): JSX.Element | null {
    // Held here rather than read on each render: this component lives in a menu that stays open while
    // the canvas changes under it, and the ring has to move to the colour that was just picked.
    const [colour, setColour] = useState(() => api?.getAppState().viewBackgroundColor ?? TRANSPARENT);

    useEffect(() => api?.onChange((_elements, state) => setColour(state.viewBackgroundColor)), [api]);

    if (!api) {
        return null;
    }

    const choose = (next: string): void => {
        api.updateScene({
            appState: { viewBackgroundColor: next },
            // A colour is a change to the drawing, and undo is where somebody who did not mean it will
            // reach first.
            captureUpdate: CaptureUpdateAction.IMMEDIATELY
        });
    };

    return (
        <div style={{ marginTop: "0.5rem" }}>
            <div style={{ fontSize: ".75rem", marginBottom: ".5rem" }}>Canvas background</div>
            <div style={{ padding: "0 0.625rem" }}>
                <div className="color-picker__top-picks note-canvas-picks">
                    {CANVAS_PICKS.map((pick) => (
                        <button
                            key={pick.colour}
                            type="button"
                            title={pick.label}
                            aria-label={pick.label}
                            aria-pressed={pick.colour === colour}
                            data-testid={`canvas-background-${pick.colour}`}
                            className={[
                                "color-picker__button",
                                // Every pick is a pale paper, and Paper is white on a white menu:
                                // Excalidraw draws the hairline only for a swatch that asks for it.
                                "has-outline",
                                pick.colour === colour ? "active" : "",
                                pick.colour === TRANSPARENT ? "is-transparent" : ""
                            ]
                                .filter(Boolean)
                                .join(" ")}
                            style={{ "--swatch-color": pick.colour } as CSSProperties}
                            onClick={() => choose(pick.colour)}
                        >
                            <div className="color-picker__button-outline" />
                        </button>
                    ))}
                    {/*
                        Any other colour. A native input rather than Excalidraw's shade grid, which is
                        not exported on its own — and which would be the same five papers again.
                    */}
                    <label
                        className="color-picker__button note-canvas-swatch"
                        title="Another colour…"
                        aria-label="Another colour"
                    >
                        <input
                            type="color"
                            data-testid="canvas-background-custom"
                            value={CANVAS_PICKS.some((pick) => pick.colour === colour) ? "#ffffff" : colour}
                            onChange={(event) => choose(event.target.value)}
                        />
                    </label>
                </div>
            </div>
        </div>
    );
}
