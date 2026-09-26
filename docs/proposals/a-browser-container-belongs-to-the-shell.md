# Proposal — A browser container belongs to the shell, not to a plugin

- **Status:** open — written as ADR 0047, never decided; the trade in "Consequences" wants a decision before it is built
- **Date:** 2026-08-19
- **Follows:** [ADR 0002](../adr/0002-the-desktop-app-is-electron-around-a-local-origin.md); implements D10

## Context

D10 defers the Website container to the native apps: "`X-Frame-Options`/CSP make in-browser framing
unreliable, and a header-stripping proxy is an SSRF liability. Web shows a link card." `Note.md` §7.11
describes what it should be — address bar, back/forward, a configurable default page.

The desktop app now exists, so the deferral has run out. What has not been decided is **who owns the
view**, and the answer matters more than it looks.

## The problem with the obvious shape

The obvious shape is a `website` plugin whose view is an Electron `<webview>`. It cannot be that,
because of what turning `webviewTag` on means.

D4's isolation claim has two halves: style leakage and **data exfiltration**. The second is enforced
by exactly one thing — `connect-src 'self'` — and it is the reason plugin assets are proxied through
the platform's own origin rather than fetched from the plugin's. Plugin code runs in the shell's page.
`webviewTag: true` puts a webview constructor in that page, and a webview navigates to any URL it is
given: a plugin that wanted to send something out would put it in a query string. That is an
exfiltration channel, and it would be open to every plugin, not only to the one that wanted it.

**And it is not specific to `<webview>`.** `WebContentsView` in the main process has the same
property once there is any bridge method that means "open a browser at this URL", because the bridge
is exposed to the whole renderer world, which plugins share.

## Decision (proposed)

**The browser container is a core container type owned by the platform**, like `chat` is
([ADR 0009](../adr/0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md)) — not a plugin. Only shell code creates a view,
and the shell is not the thing D4 is defending against.

- In a **browser**: a link card with the title, the address, and "open externally". Exactly what D10
  says the web build shows, and it is not a stub — it is the honest rendering of a container the web
  cannot host.
- In the **desktop app**: a real embedded view, with the address bar, back/forward and default page
  §7.11 asks for.
- Every attachment is vetted in the main process (`will-attach-webview`): `nodeIntegration: false`,
  `contextIsolation: true`, `sandbox: true`, no preload, a partition of its own so the browsed web's
  cookies never touch the app's, and `http(s)` only — no `file:`, no custom scheme.

## Consequences — and the decision that is wanted

**The channel narrows but does not close.** With `webviewTag: true` in the renderer's preferences, a
plugin that wanted to exfiltrate could still construct one, because the constructor is a property of
the page rather than of the caller. The mitigations above make a webview safe to _host_; none of them
makes it impossible to _create_.

So the honest options are:

1. **Accept it.** D4 is explicit that isolation "is about style leakage and data exfiltration, not
   about defending against a hostile plugin author", and every plugin in this instance is first-party.
   The webview is vetted, partitioned and sandboxed, and the residual channel is a plugin author who
   has decided to be hostile — which the model already says is out of scope.
2. **Refuse the feature.** Keep `webviewTag` off, ship the link card everywhere, and treat D10's
   promise as unmet.
3. **Separate the page.** Give the browser container its own `BrowserWindow` — a real window, its own
   renderer, no plugin code in it, `webviewTag` off in the shell. It costs the thing §7.11 wanted (a
   browser _in a pane_, beside your notes) and keeps the isolation claim exactly as it is.

**Option 1 is what the spec's own words imply**, and it is what this ADR proposes — but it is a
deliberate widening of the one boundary the plugin system's security story rests on, so it is written
down as a question rather than taken as read.

Nothing here is built. The rest of the desktop work does not depend on it.
