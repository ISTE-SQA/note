import { Menu, type MenuItemConstructorOptions } from "electron";

/**
 * The macOS menu bar (ADR 0002).
 *
 * Windows and Linux have no menu at all — `createWindow` removes it. A Mac cannot do without one: the
 * platform delivers ⌘C, ⌘V, ⌘Q and ⌘H *through* the menu, so an application with none is one where
 * they do nothing. Electron's default would do, except that its Help menu links to Electron's own
 * site and it knows nothing about a second window.
 *
 * A key the page handles itself never gets here: an accelerator fires only for a keydown nobody
 * prevented, which is what leaves ⌘Z to the editors. The same goes for what `registerAccelerators`
 * takes in `window.ts`; the entries that repeat one are for finding it, and for when no window is open.
 */
export interface MacMenuOptions {
    onNewWindow: () => void;
    development: boolean;
}

/** The menu bar as Electron's template, so that what it offers can be read without an application. */
export function macMenuTemplate(options: MacMenuOptions): MenuItemConstructorOptions[] {
    return [
        { role: "appMenu" },
        {
            label: "File",
            submenu: [
                { label: "New Window", accelerator: "Command+M", click: () => options.onNewWindow() },
                { type: "separator" },
                { role: "close" }
            ]
        },
        { role: "editMenu" },
        {
            label: "View",
            submenu: [
                { role: "reload" },
                { role: "forceReload" },
                ...(options.development ? [{ role: "toggleDevTools" } as const] : []),
                { type: "separator" },
                { role: "resetZoom" },
                { role: "zoomIn" },
                { role: "zoomOut" },
                { type: "separator" },
                { role: "togglefullscreen" }
            ]
        },
        {
            // Spelled out rather than `windowMenu`, whose Minimize claims the ⌘M that opens a window here.
            role: "window",
            submenu: [
                { label: "Minimize", click: (_item, window) => window?.minimize() },
                { role: "zoom" },
                { type: "separator" },
                { role: "front" }
            ]
        }
    ];
}

/** Puts the menu bar up on macOS; does nothing on a platform whose windows have no menu. */
export function installMacMenu(options: MacMenuOptions): void {
    if (process.platform === "darwin") {
        Menu.setApplicationMenu(Menu.buildFromTemplate(macMenuTemplate(options)));
    }
}
