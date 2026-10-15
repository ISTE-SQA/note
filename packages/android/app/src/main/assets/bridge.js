// The bridge between the shell and the Android app (ADR 0211): what `packages/desktop/preload.cjs`
// is to the desktop app, for a WebView.
//
// Injected at document start by MainActivity, for the app's own loopback origin only, so it is in
// place before the shell's first script reads `window.note`. There is no IPC here: every call is a
// POST to `/__native/invoke` on the same origin, answered by the app's Node (`android/main.ts`), and
// every event arrives on `/__native/events`. Both carry the launch cookie like any other request, so
// a page anywhere else that found the port is refused before it is heard.
//
// **Only what this app can actually do is offered.** The shell feature-detects every method, so
// leaving one out is how it learns there is no window to raise, no directory to pick and no
// installer to download — which is the truth on a phone.
//
// The clock placeholder below is replaced by the app with how this phone writes a time, before injection.
(() => {
    if (window.note || location.hostname !== "127.0.0.1") {
        return;
    }

    const invoke = async (channel, payload) => {
        const response = await fetch("/__native/invoke", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ channel, payload: payload === undefined ? null : payload }),
            credentials: "same-origin",
            cache: "no-store"
        });
        if (!response.ok) {
            throw new Error(`The app answered ${response.status}`);
        }
        const answer = await response.json();
        return answer === null ? undefined : answer;
    };

    // One stream for every subscription, opened on first use and reopened by EventSource itself.
    const listeners = new Map();
    let events;
    const on = (channel, listener) => {
        if (!events) {
            events = new EventSource("/__native/events");
            events.onmessage = (message) => {
                let frame;
                try {
                    frame = JSON.parse(message.data);
                } catch {
                    return;
                }
                for (const handler of listeners.get(frame.channel) ?? []) {
                    try {
                        handler(...(frame.args ?? []));
                    } catch (error) {
                        // A listener's own fault, reported where the page's other errors go.
                        // eslint-disable-next-line no-console
                        console.error(error);
                    }
                }
            };
        }
        if (!listeners.has(channel)) {
            listeners.set(channel, new Set());
        }
        listeners.get(channel).add(listener);
        return () => listeners.get(channel)?.delete(listener);
    };

    // The back button (ADR 0210). MainActivity asks `__noteBack()` on every press and goes to the
    // background only on `false`; the shell answers through the one listener it registers.
    let back;
    Object.defineProperty(window, "__noteBack", {
        value: () => {
            try {
                return back ? back() === true : false;
            } catch (error) {
                // eslint-disable-next-line no-console
                console.error(error);
                return false;
            }
        }
    });

    // Formatting from the system's selection toolbar (MainActivity.FormatActions). The editor says
    // whether a formattable selection has the focus; a tap on Bold comes back as `__noteFormat`.
    // Several of each, because every plugin bundles its own copy of the editor: the toolbar offers
    // formatting while any of them says yes, and a tap goes to all of them — only the one whose
    // editor has the focus acts on it.
    const formats = new Set();
    const formattable = new Set();
    Object.defineProperty(window, "__noteFormat", {
        value: (name) => {
            for (const listener of formats) {
                try {
                    listener(String(name));
                } catch (error) {
                    // eslint-disable-next-line no-console
                    console.error(error);
                }
            }
        }
    });

    const note = {
        desktop: true,
        // Raised with the desktop's in step: `packages/desktop/preload.cjs`.
        contract: 5,
        platform: "android",
        clock: __NOTE_CLOCK__,
        configure: (url) => invoke("configure", url),
        offline: (policy) => invoke("offline", policy),
        outbox: (command) => invoke("outbox", command),
        onOutboxChanged: (listener) => on("note:outbox-changed", () => listener()),
        notify: (notification) => invoke("notify", notification),
        closeNotifications: (ids) => invoke("notify-close", Array.isArray(ids) ? ids : null),
        onNotificationActivated: (listener) =>
            on("note:notification-activated", (id, containerId) =>
                listener(String(id ?? ""), typeof containerId === "string" ? containerId : undefined)
            ),
        info: () => invoke("info"),
        server: () => invoke("server"),
        onServerChanged: (listener) => on("note:server-changed", (online) => listener(Boolean(online))),
        // What another app shared into this one: what is waiting, that it has been placed, and a
        // share arriving while the shell is open (`packages/desktop/src/android/share.ts`).
        shares: () => invoke("shares"),
        shareDone: (id) => invoke("share-done", String(id)),
        onShare: (listener) => on("note:share", () => listener()),
        // Whether this phone is registered for pushed notifications, for Settings (ADR 0211).
        push: () => invoke("push"),
        onBack: (listener) => {
            back = listener;
            return () => {
                if (back === listener) {
                    back = undefined;
                }
            };
        },
        selectionFormats: (value, owner) => {
            if (value) {
                formattable.add(owner);
            } else {
                formattable.delete(owner);
            }
            window.NoteAndroid?.setFormattable?.(formattable.size > 0);
        },
        onFormat: (listener) => {
            formats.add(listener);
            return () => formats.delete(listener);
        },
        // Text the shell built, into Downloads: a `blob:` link goes nowhere in a WebView. The stored
        // name, or null when it could not be written (`TextDownload.kt`).
        saveFile: (name, mime, text) =>
            window.NoteAndroid?.saveFile?.(String(name), String(mime), String(text)) ?? null,
        // The status bar is drawn by the app and follows the shell's theme.
        setTheme: (dark) => window.NoteAndroid?.setTheme?.(Boolean(dark))
    };
    Object.defineProperty(window, "note", { value: Object.freeze(note), writable: false, configurable: false });
})();
