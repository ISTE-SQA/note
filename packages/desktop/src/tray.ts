import { existsSync } from "node:fs";
import { join } from "node:path";
import { app, Menu, nativeImage, Tray, type NativeImage } from "electron";
import type { Logger } from "./logger.js";

/**
 * The app's place in the notification area, which is what lets it live without a window.
 *
 * A notification comes through the window's socket (ADR 0053): with no renderer, nothing hears the
 * server say anything. So closing the last window hides it instead, and the app keeps running in
 * the background — and a process with no window has to be somewhere a person can find it again, to
 * bring it back or to quit it. This is that somewhere.
 *
 * It can fail to exist. A Linux desktop with no status-notifier host (GNOME without its extension, a
 * headless session) either throws or quietly shows nothing, and a build without the image cannot draw
 * one. `createTray` answers undefined when it knows, and the caller then keeps the old behaviour —
 * closing the last window quits. Where it cannot know (a host that accepts the icon and never shows
 * it), launching the app again still reveals the hidden window through `second-instance`.
 */

export interface TrayOptions {
    log: Logger;
    /** "Open Note", and a click on the icon itself where the platform has one. */
    onOpen: () => void;
    onNewWindow: () => void;
    onQuit: () => void;
}

/** Where the icon is: beside the asar when packaged (`electron-builder.yml`), the build resource otherwise. */
export function trayIconPath(packaged: boolean, resourcesPath: string): string {
    return packaged ? join(resourcesPath, "icon.png") : join(import.meta.dirname, "..", "build", "icon.png");
}

/**
 * Whether this session has nowhere a tray could live, known before asking for one.
 *
 * On Linux a tray icon is a status notifier registered over the session bus. With no bus, or under
 * Chromium's headless backend (how `e2e-desktop` launches the app), `new Tray` has nothing to register
 * with, and a failure there is not something the `try` below can be relied on to see — it may just as
 * well construct an icon nobody will ever be shown. Either way the honest answer is that there is no
 * tray, which keeps closing the last window a quit rather than a hidden process with no way back.
 */
function nowhereToLive(): boolean {
    if (process.platform !== "linux") {
        return false;
    }
    return app.commandLine.getSwitchValue("ozone-platform") === "headless" || !process.env.DBUS_SESSION_BUS_ADDRESS;
}

/**
 * The tray icon and its menu, or undefined on a desktop with nowhere to put one — in which case
 * closing the last window quits.
 */
export function createTray(icon: string, options: TrayOptions): Tray | undefined {
    if (nowhereToLive()) {
        options.log.info("no desktop session to put a tray icon in; closing the last window quits");
        return undefined;
    }
    if (!existsSync(icon)) {
        options.log.warn({ icon }, "no tray icon in this build; closing the last window quits");
        return undefined;
    }
    const image = nativeImage.createFromPath(icon);
    if (image.isEmpty()) {
        options.log.warn({ icon }, "the tray icon could not be read; closing the last window quits");
        return undefined;
    }
    // The source is 512px. Windows draws a tray icon at 16 points, most Linux panels at 22–24.
    const size = process.platform === "linux" ? 24 : 16;
    let tray: Tray;
    try {
        tray = new Tray(
            process.platform === "darwin"
                ? menuBarImage(image)
                : image.resize({ width: size, height: size, quality: "best" })
        );
    } catch (error) {
        options.log.warn(
            { err: error },
            "could not put the app in the notification area; closing the last window quits"
        );
        return undefined;
    }
    // Said on success too: "no tray icon" reports read the same whether the icon was never made or
    // was made and hidden by the platform (Windows 11 puts every new icon behind the overflow arrow),
    // and only this line tells them apart.
    options.log.info({ size }, "put the app in the notification area");
    tray.setToolTip("Note");
    tray.setContextMenu(
        Menu.buildFromTemplate([
            { label: "Open Note", click: () => options.onOpen() },
            { label: "New window", click: () => options.onNewWindow() },
            { type: "separator" },
            { label: "Quit Note", click: () => options.onQuit() }
        ])
    );
    // Windows and Linux: a click on the icon is "show me". On macOS a click opens the menu, which is
    // what the platform does for every status item, and `click` is not wanted there.
    if (process.platform !== "darwin") {
        tray.on("click", () => options.onOpen());
    }
    return tray;
}

/**
 * The mark as a macOS menu bar item: a **template**, which the system fills in black or white to suit
 * the bar it is on, with a second representation for Retina displays — `resize` alone makes a
 * 16-pixel image, and every Mac sold today would draw it doubled.
 */
function menuBarImage(source: NativeImage): NativeImage {
    const points = 18;
    const image = nativeImage.createEmpty();
    for (const scaleFactor of [1, 2]) {
        const pixels = points * scaleFactor;
        const buffer = source.resize({ width: pixels, height: pixels, quality: "best" }).toPNG();
        image.addRepresentation({ scaleFactor, width: pixels, height: pixels, buffer });
    }
    image.setTemplateImage(true);
    return image;
}
