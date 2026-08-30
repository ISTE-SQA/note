/**
 * The first thing a fresh installation shows: which server is this?
 *
 * It is served by {@link LocalOrigin} rather than loaded from a file so that it shares the app's one
 * origin — the same preload, the same launch secret, and no second security context to reason about.
 * Its script is a separate response rather than inline, so the page can be given a policy as strict
 * as the shell's without an `'unsafe-inline'` that would then exist in the app for ever.
 *
 * The styling is deliberately self-contained and small. This page is shown before the shell has ever
 * been fetched — on a machine that may have no network at all — so it cannot depend on anything the
 * server serves, including the product's own stylesheet.
 */

import { defaultGateway } from "./vpn/settings.js";

export const setupPolicy =
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'none';";

export const setupHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Connect to Note</title>
<style>
  :root { color-scheme: light dark; --bg: #ffffff; --fg: #18181b; --muted: #71717a; --line: #e4e4e7;
          --brand: #4f46e5; --brand-fg: #ffffff; --bad: #b91c1c; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #09090b; --fg: #fafafa; --muted: #a1a1aa; --line: #27272a; --brand: #6366f1; --bad: #f87171; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; grid-template-rows: 2.5rem 1fr; place-items: center;
         background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  /*
    The window has no title bar (see window.ts), so something on the page has to be what a person grabs
    to move it — and on this page there was nothing, which made a fresh installation a window that
    could not be moved off the middle of the screen. The shell answers this with its tab strip; here
    it is the same 40px, empty, and above the form rather than over it: a draggable region swallows
    the events inside it, so anything under one would stop taking clicks.
  */
  .titlebar { -webkit-app-region: drag; align-self: stretch; justify-self: stretch; }
  main { width: min(28rem, calc(100vw - 3rem)); }
  h1 { font-size: 1.35rem; margin: 0 0 .35rem; }
  p { color: var(--muted); margin: 0 0 1.5rem; }
  label { display: block; font-weight: 600; font-size: .8rem; margin-bottom: .4rem; }
  input { width: 100%; padding: .6rem .7rem; border: 1px solid var(--line); border-radius: .5rem;
          background: transparent; color: inherit; font: inherit; }
  input:focus-visible { outline: 2px solid var(--brand); outline-offset: 1px; }
  button { margin-top: 1rem; width: 100%; padding: .6rem; border: 0; border-radius: .5rem;
           background: var(--brand); color: var(--brand-fg); font: inherit; font-weight: 600; cursor: pointer; }
  button[disabled] { opacity: .6; cursor: default; }
  .note, .error { margin-top: .9rem; font-size: .85rem; min-height: 1.2rem; }
  .note { color: var(--muted); }
  .error { color: var(--bad); }
  details { margin-top: 1.25rem; border-top: 1px solid var(--line); padding-top: 1rem; }
  summary { cursor: pointer; font-size: .85rem; color: var(--muted); }
  details label { margin-top: .9rem; }
  details p { margin: .6rem 0 0; font-size: .8rem; }
</style>
</head>
<body>
<div class="titlebar"></div>
<main>
  <h1>Connect to Note</h1>
  <p>The address of the server this machine should work against.</p>
  <label for="url">Server address</label>
  <input id="url" type="url" inputmode="url" autocomplete="off" spellcheck="false"
         placeholder="https://note.example.org" autofocus />
  <!--
    Folded away, because most people are on a network where none of this is needed. It is here at all
    because a server inside a university cannot be reached to be checked without it, and being told
    "could not reach a Note server at that address" on a fresh installation at home is a dead end
    (ADR 0048).
  -->
  <details id="vpn-details">
    <summary>The server is inside the university network</summary>
    <label for="vpn-gateway">VPN gateway</label>
    <input id="vpn-gateway" type="text" autocomplete="off" spellcheck="false" value="${defaultGateway}" />
    <label for="vpn-username">VPN username</label>
    <input id="vpn-username" type="text" autocomplete="off" spellcheck="false"
           placeholder="ac000000@uni-stuttgart.de" />
    <label for="vpn-password">VPN password</label>
    <input id="vpn-password" type="password" autocomplete="off" />
    <p>Kept in this computer's keyring. Only this app's traffic to the server goes through the VPN.</p>
  </details>
  <button id="go" type="button">Connect</button>
  <div class="note" id="note"></div>
  <div class="error" id="error"></div>
</main>
<script src="/__setup.js"></script>
</body>
</html>`;

export const setupScript = `
// \`note\` is taken: \`contextBridge\` defines it on the window as a non-configurable property, and a
// top-level \`const note\` in a classic script is then a redeclaration the whole file dies on.
const input = document.getElementById("url");
const button = document.getElementById("go");
const status = document.getElementById("note");
const failure = document.getElementById("error");
const gateway = document.getElementById("vpn-gateway");
const username = document.getElementById("vpn-username");
const secret = document.getElementById("vpn-password");

function connect() {
    const value = input.value.trim();
    if (!value) {
        failure.textContent = "Enter the address of your Note server.";
        return;
    }
    failure.textContent = "";
    // Only sent when there is something to send: an empty form must not switch the VPN on.
    const vpn = username.value.trim() && secret.value
        ? { mode: "auto", gateway: gateway.value.trim(), username: username.value.trim(), password: secret.value }
        : undefined;
    status.textContent = vpn ? "Connecting to the VPN\\u2026" : "Looking for a Note server there\\u2026";
    button.disabled = true;
    window.note.configure({ url: value, vpn }).then(
        (result) => {
            if (result.ok) {
                status.textContent = "Found it. Opening\\u2026";
                return;
            }
            status.textContent = "";
            failure.textContent = result.message;
            button.disabled = false;
        },
        (reason) => {
            status.textContent = "";
            failure.textContent = String(reason && reason.message ? reason.message : reason);
            button.disabled = false;
        }
    );
}

button.addEventListener("click", connect);
input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
        connect();
    }
});
`;
