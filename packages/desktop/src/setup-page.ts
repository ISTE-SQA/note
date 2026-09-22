/**
 * The first thing a fresh installation shows: which server is this?
 *
 * It is served by {@link LocalOrigin} rather than loaded from a file so that it shares the app's one
 * origin — the same preload, the same launch secret, and no second security context to reason about.
 * Its script is a separate response rather than inline, so the page can be given a policy as strict
 * as the shell's without an `'unsafe-inline'` that would then exist in the app for ever.
 *
 * ### Why the styling is a transcription rather than an import
 *
 * This page is shown **before the shell has ever been fetched**, on a machine that may have no
 * network at all, so it cannot depend on anything the server serves — including the product's own
 * stylesheet and its webfont. What it can do, and did not, is *look like the product anyway*: it had
 * a palette of its own invention (an indigo `#4f46e5` where the brand is a blue, a `.5rem` radius
 * where the product's is `.625rem`, its own greys) and the result was a window that visibly belonged
 * to a different application than the sign-in screen it hands over to one second later.
 *
 * So the tokens below are **copied from `packages/client/src/index.css`**, values and all, and the
 * few components this page has are the shapes `@note/ui` gives them: `Card`, `Input`, `Button` and
 * `text-destructive`, at the sizes `LoginView` uses. That is a duplication, and a deliberate one —
 * the alternative is a first-run page that cannot draw itself without the server it is asking for.
 * **If a token's value changes in `index.css`, change it here too**; nothing else in the build will
 * notice, because nothing else can.
 *
 * `prefers-color-scheme` is the right basis here and only here: the theme a person chose lives in
 * their account, and on this page there is no account yet and no server to ask.
 */

import { defaultGateway } from "./vpn/settings.js";

// `connect-src 'self'` is for the Android app, whose bridge is HTTP to this origin rather than IPC
// (ADR 0211); the page itself fetches nothing.
export const setupPolicy =
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'none';";

/**
 * What this installer was built knowing (ADR 0101).
 *
 * An installer published to an instance is built *for* that instance, so making everyone who runs it
 * type the address back in is asking a question whose answer was known at build time. These come from
 * `scripts/build-desktop.mjs` through `packages/desktop/scripts/package.mjs`; see `build-defaults.ts`.
 */
export interface SetupDefaults {
    /** The server this installer was built for. Prefilled, not forced — it is still a text field. */
    url?: string;
    /**
     * Whether that server is only reachable from inside the university network.
     *
     * Opens the VPN section rather than filling anything in: the gateway is a default already and the
     * credentials are the person's own. What it removes is the dead end — a fresh installation at
     * home being told "could not reach a Note server at that address" with the reason folded away.
     */
    vpnRequired?: boolean;
    /**
     * Why this page is showing on an app that already had a server, in the error line under the
     * button. Set only when the saved address is one this app no longer connects to (see
     * `Session.serverUrl`), so that the page is not a mystery to somebody who was using the app
     * yesterday.
     */
    notice?: string;
}

/** For an HTML attribute or text, because a baked-in URL is still a string going into markup. */
function attr(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function setupHtml(defaults: SetupDefaults = {}): string {
    const url = defaults.url ? ` value="${attr(defaults.url)}"` : "";
    const vpn = defaults.vpnRequired === true;
    const notice = defaults.notice ? attr(defaults.notice) : "";
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Connect to Note</title>
<style>
  /*
    The product's tokens, transcribed from the shell's index.css. See the note at the top of this
    file for why they are copied rather than imported.
  */
  :root {
    color-scheme: light;
    --radius: 0.625rem;
    --background: oklch(1 0 0);
    --foreground: oklch(0.13 0.028 261.692);
    --card: oklch(1 0 0);
    --card-foreground: oklch(0.13 0.028 261.692);
    --primary: oklch(0.21 0.034 264.665);
    --primary-foreground: oklch(0.985 0.002 247.839);
    --muted-foreground: oklch(0.551 0.027 264.364);
    --border: oklch(0.928 0.006 264.531);
    --input: oklch(0.928 0.006 264.531);
    --input-bg: transparent;
    --destructive: oklch(0.577 0.245 27.325);
    --brand: oklch(0.55 0.24 260);
    --ring: var(--brand);
    /* Tailwind's default --font-sans, which is what the product renders in. */
    --font-sans: ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji",
                 "Segoe UI Symbol", "Noto Color Emoji";
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --background: oklch(0.13 0.028 261.692);
      --foreground: oklch(0.985 0.002 247.839);
      --card: oklch(0.21 0.034 264.665);
      --card-foreground: oklch(0.985 0.002 247.839);
      --primary: oklch(0.928 0.006 264.531);
      --primary-foreground: oklch(0.21 0.034 264.665);
      --muted-foreground: oklch(0.707 0.022 261.325);
      --border: oklch(1 0 0 / 10%);
      --input: oklch(1 0 0 / 15%);
      /* \`dark:bg-input/30\` on Input — a field is a shade lighter than the card it sits on. */
      --input-bg: oklch(1 0 0 / 4.5%);
      --destructive: oklch(0.704 0.191 22.216);
      --brand: oklch(0.74 0.17 258);
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: grid; grid-template-rows: 2.5rem 1fr;
         background: var(--background); color: var(--foreground);
         font-family: var(--font-sans); font-size: 1rem; line-height: 1.5;
         -webkit-font-smoothing: antialiased; }
  /*
    The form scrolls, and it has to: with the VPN section open — which an installer built for a
    server inside the university opens by itself — the card is taller than the window this page is
    first drawn in, and a body sized to the viewport simply clips it. The Connect button was below
    the fold and there was no way to reach it.

    A native scroller rather than the product's \`ScrollArea\` because this page has no components in
    it at all; that rule is about the shell and the plugins, which have one.
  */
  .scroll { overflow-y: auto; display: grid; place-items: center; padding: 0 1.5rem; }
  /*
    The window has no title bar (see window.ts), so something on the page has to be what a person grabs
    to move it — and on this page there was nothing, which made a fresh installation a window that
    could not be moved off the middle of the screen. The shell answers this with its tab strip; here
    it is the same 40px, empty, and above the form rather than over it: a draggable region swallows
    the events inside it, so anything under one would stop taking clicks.
  */
  .titlebar { -webkit-app-region: drag; align-self: stretch; justify-self: stretch; }
  /* \`max-w-sm\` and the same column the sign-in screen is built as. */
  main { width: min(24rem, 100%); display: flex; flex-direction: column;
         align-items: center; gap: 1.5rem; padding: 1.5rem 0 2.5rem; }
  .mark { display: flex; flex-direction: column; align-items: center; gap: .75rem; }
  .mark svg { width: 3rem; height: 3rem; }
  .mark h1 { font-size: 1.5rem; line-height: 2rem; font-weight: 600; letter-spacing: -.025em; margin: 0; }
  /* Card: bg-card, rounded-xl, border, py-6, shadow-sm. */
  .card { width: 100%; background: var(--card); color: var(--card-foreground);
          border: 1px solid var(--border); border-radius: calc(var(--radius) + 4px);
          padding: 1.5rem; box-shadow: 0 1px 2px 0 oklch(0 0 0 / 5%); }
  h2 { font-size: 1rem; font-weight: 600; line-height: 1; letter-spacing: -.015em; margin: 0; }
  .lede { color: var(--muted-foreground); font-size: .875rem; margin: .375rem 0 0; }
  form { display: flex; flex-direction: column; gap: 1rem; margin-top: 1.5rem; }
  .field { display: flex; flex-direction: column; gap: .5rem; }
  label { font-size: .875rem; font-weight: 500; line-height: 1; }
  /* Input: h-9, rounded-md, border-input, px-3 py-1, text-sm, shadow-xs. */
  input { height: 2.25rem; width: 100%; min-width: 0; padding: .25rem .75rem;
          border: 1px solid var(--input); border-radius: calc(var(--radius) - 2px);
          background: var(--input-bg); color: inherit; font: inherit; font-size: .875rem;
          box-shadow: 0 1px 2px 0 oklch(0 0 0 / 5%);
          transition: color .15s, box-shadow .15s, border-color .15s; }
  input::placeholder { color: var(--muted-foreground); }
  /* focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-3 */
  input:focus-visible { outline: none; border-color: var(--ring);
                        box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 50%, transparent); }
  /* Button, default variant and default size: h-9, rounded-md, bg-primary, text-sm font-medium. */
  button { height: 2.25rem; width: 100%; padding: .5rem 1rem; border: 0;
           border-radius: calc(var(--radius) - 2px); background: var(--primary);
           color: var(--primary-foreground); font: inherit; font-size: .875rem; font-weight: 500;
           cursor: pointer; transition: opacity .15s; }
  button:hover { opacity: .9; }
  button[disabled] { opacity: .5; pointer-events: none; }
  /*
    One reserved row, not two. Space is held so that a message appearing does not move the button
    somebody is about to press — but \`connect()\` clears each before setting the other, so they are
    never both filled, and reserving a line for each just left a gap under the button.
  */
  .status { font-size: .875rem; min-height: 1.25rem; }
  .note { color: var(--muted-foreground); }
  .error { color: var(--destructive); }
  details { border-top: 1px solid var(--border); padding-top: 1rem; }
  summary { cursor: pointer; font-size: .875rem; color: var(--muted-foreground); }
  details > *:not(summary) { margin-top: .75rem; }
  details .field { gap: .5rem; }
  details p { color: var(--muted-foreground); font-size: .8125rem; margin: 0; }
</style>
</head>
<body>
<div class="titlebar"></div>
<div class="scroll">
<main>
  <!--
    The mark, as the sign-in screen draws it — this page hands over to that one, and the two looking
    like different products was the whole of the report. Inline rather than an <img> so it needs
    nothing fetched; the colours are literal in the shell too, because a logo that changes hue
    between light and dark is two logos.
  -->
  <div class="mark">
    <svg viewBox="0 0 24 24" fill="none" stroke="url(#note-mark-a)" stroke-width="2"
         stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <defs>
        <linearGradient id="note-mark-a" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="#FFD24D" />
          <stop offset=".55" stop-color="#F7B01E" />
          <stop offset="1" stop-color="#E07C0A" />
        </linearGradient>
        <linearGradient id="note-mark-b" x1="12.8" y1="13" x2="17.7" y2="18" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="#FFE694" />
          <stop offset="1" stop-color="#FBBF24" />
        </linearGradient>
      </defs>
      <path d="M 10.3 2.781 A 3.4 3.4 0 0 1 13.7 2.781 L 19.133 5.919 A 3.4 3.4 0 0 1 20.833 8.863 L 20.833 15.137 A 3.4 3.4 0 0 1 19.133 18.081 L 13.7 21.219 A 3.4 3.4 0 0 1 10.3 21.219 L 4.867 18.081 A 3.4 3.4 0 0 1 3.167 15.137 L 3.167 8.863 A 3.4 3.4 0 0 1 4.867 5.919 L 10.3 2.781 Z" />
      <path d="M 6.797 8.463 H 16.4" />
      <path d="M 6.797 11.968 H 13.204" />
      <path d="M 6.797 15.474 H 10.502" />
      <path d="M 17.681 15.474 Q 15.716 15.959 15.231 17.924 Q 14.745 15.959 12.781 15.474 Q 14.745 14.989 15.231 13.024 Q 15.716 14.989 17.681 15.474 Z" fill="url(#note-mark-b)" stroke="none" />
    </svg>
    <h1>Note</h1>
  </div>
  <div class="card">
    <h2>Connect to Note</h2>
    <p class="lede">The address of the server this machine should work against.</p>
    <form>
      <div class="field">
        <label for="url">Server address</label>
        <input id="url" type="url" inputmode="url" autocomplete="off" spellcheck="false"
               placeholder="https://note.example.org" autofocus${url} />
      </div>
      <!--
        Folded away, because most people are on a network where none of this is needed. It is here at
        all because a server inside a university cannot be reached to be checked without it, and being
        told "could not reach a Note server at that address" on a fresh installation at home is a dead
        end (ADR 0048). An installer built for a server that *is* inside the university opens it.
      -->
      <details id="vpn-details"${vpn ? " open" : ""}>
        <summary>${
            vpn ? "This server is inside the university network" : "The server is inside the university network"
        }</summary>
        <div class="field">
          <label for="vpn-gateway">VPN gateway</label>
          <input id="vpn-gateway" type="text" autocomplete="off" spellcheck="false" value="${attr(defaultGateway)}" />
        </div>
        <div class="field">
          <label for="vpn-username">VPN username</label>
          <input id="vpn-username" type="text" autocomplete="off" spellcheck="false"
                 placeholder="ac000000@uni-stuttgart.de" />
        </div>
        <div class="field">
          <label for="vpn-password">VPN password</label>
          <input id="vpn-password" type="password" autocomplete="off" />
        </div>
        <p>Kept in this computer's keyring. Only this app's traffic to the server goes through the VPN.</p>
      </details>
      <button id="go" type="button">Connect</button>
      <div class="status">
        <span class="note" id="note"></span>
        <span class="error" id="error">${notice}</span>
      </div>
    </form>
  </div>
</main>
</div>
<script src="/__setup.js"></script>
</body>
</html>`;
}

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
// A prefilled address is the ordinary case for an installer built for one instance: put the cursor
// where somebody would have to click anyway, at the end of what is already there.
if (input.value) {
    input.select();
}
`;
