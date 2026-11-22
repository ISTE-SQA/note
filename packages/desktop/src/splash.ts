import { BrowserWindow, nativeTheme } from "electron";

/**
 * The mark, on screen from the moment Electron is ready until the first window has painted.
 *
 * The window is created hidden and shown at `ready-to-show` (`window.ts`), which is right for the
 * window — nobody wants to watch an empty frame fill in — and wrong for the launch: until that paint
 * there was **nothing** on screen, so a click on the icon looked like a click that did nothing. On a
 * laptop just booted that was eight to nineteen seconds (ADR 0041), and a second click then.
 *
 * Its own small window rather than the real one shown early: the real one's first navigation is to
 * the loopback origin, which is not serving yet when this appears, and it carries a launch secret a
 * placeholder page has no business with. This one loads a `data:` page with the logo inlined — no
 * script, no request, nothing to wait for — so it paints in the first frame it has.
 */

/** `docs/brand/icon-badge.svg`, inlined. */
const mark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="96" height="96" fill="none">
<defs><linearGradient id="a" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
<stop offset="0" stop-color="#FFD24D"/><stop offset=".55" stop-color="#F7B01E"/><stop offset="1" stop-color="#E07C0A"/>
</linearGradient></defs>
<path d="M 10.3 2.781 A 3.4 3.4 0 0 1 13.7 2.781 L 19.133 5.919 A 3.4 3.4 0 0 1 20.833 8.863 L 20.833 15.137 A 3.4 3.4 0 0 1 19.133 18.081 L 13.7 21.219 A 3.4 3.4 0 0 1 10.3 21.219 L 4.867 18.081 A 3.4 3.4 0 0 1 3.167 15.137 L 3.167 8.863 A 3.4 3.4 0 0 1 4.867 5.919 L 10.3 2.781 Z" fill="url(#a)"/>
<g stroke="#1B1408" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
<path d="M 6.797 8.463 H 16.4"/><path d="M 6.797 11.968 H 13.204"/><path d="M 6.797 15.474 H 10.502"/></g>
<path d="M 17.681 15.474 Q 15.716 15.959 15.231 17.924 Q 14.745 15.959 12.781 15.474 Q 14.745 14.989 15.231 13.024 Q 15.716 14.989 17.681 15.474 Z" fill="#FFF6DC" stroke="#1B1408" stroke-width="1.1" stroke-linejoin="round"/>
</svg>`;

/** The window's colours, which are the shell's (`window.ts` paints the same dark before a frame). */
const colours = { dark: "#09090b", light: "#ffffff" };

/** A splash that never met a window closes itself: a launch that failed must not leave a logo up. */
const giveUpAfterMs = 60_000;

export interface Splash {
    /** Closes it. Safe to call more than once, and after it has closed itself. */
    close(): void;
}

/** The small window shown while the app starts, before the first real window paints. */
export function showSplash(): Splash {
    const background = nativeTheme.shouldUseDarkColors ? colours.dark : colours.light;
    const window = new BrowserWindow({
        width: 240,
        height: 240,
        center: true,
        frame: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        focusable: false,
        backgroundColor: background,
        show: false,
        webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    const page = `<!doctype html><html><head><meta charset="utf-8"><title>Note</title></head>
<body style="margin:0;height:100vh;display:grid;place-items:center;background:${background}">${mark}</body></html>`;
    window.once("ready-to-show", () => {
        if (!window.isDestroyed()) {
            window.showInactive();
        }
    });
    void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);

    const close = (): void => {
        clearTimeout(expiry);
        if (!window.isDestroyed()) {
            window.destroy();
        }
    };
    const expiry = setTimeout(close, giveUpAfterMs);
    return { close };
}
