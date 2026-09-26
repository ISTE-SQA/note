import { ConfigProvider } from "reka-ui";
import { createApp, h, type Component } from "vue";

/**
 * Mounts a component as an app of its own, with reka's popups portalled to `teleportTo`.
 *
 * For code that has no component tree to render into — a CodeMirror command, a widget — and still
 * wants `@note/ui`'s popovers. A plain `createApp` loses the `ConfigProvider` the platform wraps every
 * plugin in (ADR 0004), so a popover inside it portals into `body`: outside the shadow root and the
 * sheet adopted into it, drawn as unstyled text in the corner of the page. `teleportTo` should be the
 * plugin's mount element (`.note-plugin-root`) when there is one.
 *
 * Answers with the unmount.
 */
export function mountWithPortal(
    component: Component,
    props: Record<string, unknown>,
    element: HTMLElement,
    teleportTo: HTMLElement
): () => void {
    const app = createApp({ render: () => h(ConfigProvider, { teleportTo }, () => h(component, props)) });
    app.mount(element);
    return () => app.unmount();
}
