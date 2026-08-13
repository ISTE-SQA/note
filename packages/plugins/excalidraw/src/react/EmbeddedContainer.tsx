import { useEffect, useRef, type JSX } from "react";

/**
 * What is inside an embeddable element: a container, mounted by the shell.
 *
 * The only thing React does here is own an empty div and its lifetime. What goes in it is
 * `ui.embed` — the platform's own mounter, which builds a shadow root, adopts the *embedded* plugin's
 * stylesheets and checks the permission — so a document embedded on a canvas is rendered by the
 * document plugin, in its own isolation, with nothing about it known here but its id. That is what
 * makes this work across plugins at all (§2.4.3): this bundle has no idea what a document is.
 *
 * It is mounted read-only. Excalidraw hands a live embeddable pointer events only once you click into
 * it, and an editor you have to click twice to reach — once for the element, once for the caret — is
 * an editor that eats the first keystroke of every sentence. Opening the container is one click on the
 * element's link.
 */
export function EmbeddedContainer({
    containerId,
    mount
}: {
    containerId: string;
    mount(containerId: string, element: HTMLElement): Promise<() => void>;
}): JSX.Element {
    const host = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const element = host.current;
        if (!element) {
            return;
        }
        let release: (() => void) | undefined;
        let cancelled = false;
        void mount(containerId, element).then(
            (dispose) => {
                if (cancelled) {
                    dispose();
                } else {
                    release = dispose;
                }
            },
            () => {
                // A container the reader may not open renders as the shell's placeholder rather than
                // rejecting; a rejection here is the platform being unreachable, and an empty frame on
                // the canvas is the honest picture of that.
            }
        );
        return () => {
            cancelled = true;
            release?.();
        };
    }, [containerId, mount]);

    return <div ref={host} className="note-canvas-embed" />;
}
