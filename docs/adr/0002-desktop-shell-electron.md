# 0002 — The desktop shell is Electron

- **Status:** accepted
- **Date:** 2026-08-19

## Context

`Note.md` D10 defers the Website plugin to "the native apps", and PLAN Milestone 11 has wanted a
desktop app since it was written. The choice was left open, with a guess attached: "Tauri or Electron
— decide with an ADR; Tauri fits the CSP/webview model better." This ADR is that decision, and it goes
the other way.

What the desktop app has to do, from the user's request and the plan in
[`docs/proposals/desktop-electron-and-offline.md`](../proposals/desktop-electron-and-offline.md):
run the existing shell, hold a local copy of the instance, keep editing while disconnected, queue what
cannot be sent yet, and eventually host a real browser view.

## Options

1. **Tauri.** A Rust host around the _system_ webview — WebView2 on Windows, WKWebView on macOS.
   Small binaries, low memory, and `loro` is a Rust library, so the local peer would be native.
2. **Electron.** A Chromium and a Node in every install. Large, and the same engine everywhere.

## Decision

Electron.

- **The webview is the product.** Under Tauri the shell would run on two engines with different CSS
  behaviour, different `ScrollArea` mechanics, different shadow-DOM quirks and different WASM
  performance — and the e2e suite, which is the only gate this repository has, runs on neither of
  them. Electron ships the engine the product is already tested in.
- **The plugin isolation claim is a Chromium claim.** D4 rests on a specific CSP implementation, on
  constructed stylesheets adopted into shadow roots, and on `'wasm-unsafe-eval'` for Loro's
  synchronous compile. Two engines mean verifying that claim twice, with no CI to do it.
- **The local peer needs a Node.** The desktop app's main process runs the loopback origin, the local
  Loro peer and the store. In Electron that is Node, and the peer is a straight reuse of what
  `CrdtService` already does on the server — snapshot plus an append-only update log. In Tauri it
  would be Rust: `loro` is native there, which is the one real argument for Tauri, at the cost of
  writing the sync engine a second time in a second language.
- **The Website plugin's webview** (D10) is a `<webview>` in Electron and a second window in Tauri.

## Consequences

- ~150 MB per install and more memory per running app than Tauri would cost. For an internal
  instance on desktop machines, that is the cheaper side of the trade.
- Chromium's security fixes arrive with a new installer rather than with the operating system's
  webview. The plan does not run an update feed, so this is a real cost and is named in the proposal:
  the shell updates itself from the server, the native part does not.
- The main process is Node and can therefore reuse `@note/protocol` and `@note/container-model`
  directly. Nothing about the wire format has to be re-described for the desktop app.
