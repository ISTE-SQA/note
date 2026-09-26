# 0052 — A platform type can have a plugin's face

- **Status:** accepted
- **Date:** 2026-08-20
- **Related:** [0004](0004-a-plugin-bundles-its-own-code-and-borrows-the-shells-runtime.md), [0036](0036-a-containers-text-is-its-plugins-answer.md), [0035](0035-what-the-agent-may-do-and-where-it-is-asked.md), [0037](0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md), [0083](0083-an-embed-is-the-thing-itself.md), [0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)

## Context

`chat` and `workflow` were drawn by the shell, and the reason given was authority: a workflow's runner
calls the operation registry as the graph's owner — the user's whole ACL, which §2.4 says no plugin may
hold — "so the canvas belongs in the shell". The second half does not follow. §2.4.3 draws the line at
the **service token**; "frontend plugins act as the user and are subject to the user's ACL". A frontend
already has exactly the user's authority, because it is the user's session making the request. The runner
is a server-side job and stays one; the canvas is a picture of it.

What actually kept the two in the shell was a handful of gaps in the plugin API — reaching a platform
route, resolving an icon by name, a button in the bottom-right corner — defended as a principle.

## Decision

**A plugin may draw a container type the platform owns**, by naming it in its manifest:

```jsonc
"renders": ["workflow"]
```

`containerTypes` declares a type into existence (containment, secrets, CRDT schema, agent schema);
`renders` declares nothing — only that the _view_ is in this bundle. The type stays the platform's: the
server creates it, executes it, and reads its layout for `GET /containers/:id/text` ([0036](0036-a-containers-text-is-its-plugins-answer.md)). A
type with those properties cannot depend on a bundle being installed; its picture can.

Rules:

- A plugin may only name a type the **platform** provides — checked at install in
  `PluginRegistry.fetchManifest`; naming another plugin's type is refused.
- Two plugins may not draw one type; the client refuses the second.
- `ContainerTypeImpl.toText` is optional and omitted for a rendered type: the platform already reads the
  layout server-side.

### What a plugin gained (`packages/plugin-api/src/context.ts`)

- **`platform.api` + `ctx.core.request`** — path prefixes on the platform's own API this frontend may call.
  The **shell** makes the request with its own token (which never crosses into plugin code), and the server
  applies the same permission checks as for a click in the shell. It is declared _reach_, not new authority,
  and anything outside the prefixes is refused in the shell. Not a general HTTP client; D4 is unchanged.
- **`ctx.ui.icon(name)`** — a lucide glyph resolved by the shell, for icons learned at runtime, so a plugin
  does not bundle all of lucide.
- **`ctx.ui.corner(button)`** — a round button over the bottom-right corner of the panes, drawn in the
  shell's style. The assistant's button lives there.
- **`platform.channels` + `ctx.core.channel`** — one named channel of the platform's socket, through the
  shell that owns the connection. **`sync` is never reachable this way**; a CRDT document is
  `ctx.document`. The `agent` channel carries a turn as it is written.
- **`NotePlugin.views` + `ui.views`** — a tab holding a surface that is **not a container** (the assistant's
  tab exists before its first message creates the conversation). The tab's `kind` is
  `"<pluginId>:<viewId>"`, with bare `chat` kept for layouts written before. `open` asks for a column,
  `tab` is reactive, `setContainer` turns the draft into a conversation in the same tab.
- **`platform.preferences` + `ctx.core.preferences`** — the user's own **platform** preferences, per
  declared key, for settings the server reads (where new chats are filed, whether the assistant asks
  first). **A write to a key the plugin did not declare is refused**, not filtered ([0050](0050-the-assistant-remembers-in-a-summary-and-a-memory-document.md)). A
  plugin's own per-person settings belong in `settings.userValues` instead.
- **`ui.openContainers()` and `ui.drag`** — what is open now, and what is on the pointer (a `dragover`
  handler cannot read it from the event).

### What stays in the shell

- **Approvals** ([0035](0035-what-the-agent-may-do-and-where-it-is-asked.md)): a question to the _person_, raised by workflows with no conversation
  anywhere near. `state/approvals.ts` and its dialog in `App.vue` are the platform's; the `agent` channel
  has two listeners.
- **Where a column goes.** A plugin asks; the shell decides.
- **The runners** — workflow job, turn runner, trigger subscriptions, operation registry — are still the
  only things holding the user's full authority.
- **Core views** (`packages/client/src/components/plugin/core-views.ts`): `document.section`
  ([0011](0011-a-pages-text-decides-its-sections-and-its-parts.md)) and `document.code`, on an argument that holds — the server _derives_ those rows from
  somebody else's text, so they cannot depend on a bundle to be readable. Core views mount without a
  shadow root.

## Consequences

- The assistant's button and its Shift-Shift shortcut arrive with a bundle, a second or so behind the
  plugin registry on a cold load. The e2e suite waits for the corner button; that is the test being
  specific, not a workaround.
- Rendered views mount in a shadow root like every plugin view — a tightening for the workflow canvas.
- **Traps when a view moves out of the shell**, each found from a screenshot rather than a type error:
  - Shell components it used must move to `@note/ui` and stop importing the shell (`ContainerField` takes
    a `ContainerPicking` that the shell answers with its dialog and a plugin with `ctx.ui.pickContainer`).
  - **Provider context does not cross into a plugin view**: `ContainerHost` mounts each view as its own
    app (`createApp`), so a shared component that injects a provider the shell set up (`TooltipProvider`)
    throws there and takes the view down. Use `data-tip` for tooltips.
  - **A plugin's stylesheet must opt in to Tailwind** with `@import "@note/ui/plugin.css"` and `@source "./"`;
    otherwise it silently borrows whatever utilities the shared sheet happens to contain.
- A type ships **one** component for every render mode; what an embed shows is refined in [0083](0083-an-embed-is-the-thing-itself.md).
