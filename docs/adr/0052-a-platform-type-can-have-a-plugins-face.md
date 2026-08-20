# ADR 0052 — A platform type can have a plugin's face

**Status:** accepted · **Date:** 2026-08-20

Supersedes the reasoning in `client/src/components/plugin/core-views.ts` that made `chat` and
`workflow` core views. Builds on ADR 0004 (plugin runtime), ADR 0026 (a shared UI library crosses
into plugins), ADR 0035 (risk classes), ADR 0036 (a container's text is its plugin's answer),
ADR 0037 (a workflow is a graph over the same operations).

## The argument that was wrong

Two of this product's container types were drawn by the shell rather than by a plugin, and the
reason given was authority:

> A workflow's runner calls the operation registry **as the person who owns the graph**, which is the
> user's whole ACL — the one thing §2.4 says no plugin may ever be handed. So a workflow plugin could
> not do anything at all, and the canvas belongs in the shell.

The first sentence is true. The second does not follow from it. §2.4.3 draws the line in a place the
argument walked past:

> Capability scoping server-side — a plugin's **service token** only permits access to containers of
> the types it declares. **Frontend plugins act as the user and are subject to the user's ACL.**

The thing that may never hold the user's whole authority is a _service_. A frontend already has
exactly the user's authority, no more and no less, because it is the user's browser session making
the request. The workflow runner is a server-side job and stays one. The canvas is a picture of what
that job did, and there was never a security reason for it to be compiled into the shell.

Nor was there a delivery reason. What actually kept those two in the shell was a handful of small
things a plugin could not do: reach a platform route, resolve an icon by name, put a button in the
bottom right corner. Three gaps in an API, defended for a year as an architectural principle.

## The decision

**A plugin may draw a container type the platform owns.** The manifest gains one field:

```jsonc
"renders": ["workflow"]
```

`containerTypes` declares a type into existence — its containment rules, its secrets, its CRDT
schema, its agent schema. `renders` declares nothing: it says the _view_ for that type is in this
bundle. The two are different claims and conflating them is what caused this.

The type stays the platform's, and for these two that is not a formality:

- the server **creates** them (a chat is created by the agent's route; a workflow's runs are rows),
- the server **executes** them (a job runs the graph; `workflow_trigger` rows are subscriptions),
- the server **reads their layout** — `GET /containers/:id/text` answers for `workflow@1` and for a
  chat's transcript with no browser involved, which is ADR 0036's whole point.

A type with those properties cannot be conditional on a bundle being installed. A type's _picture_
can be, and every other type in this product already proves it.

Rules, enforced at install (`PluginRegistry.fetchManifest`):

- a plugin may only name a type the **platform** provides; naming another plugin's is refused, because
  a type is drawn by whoever declared it;
- two plugins may not draw one type — the client refuses the second, as it always has;
- `ContainerTypeImpl.toText` becomes optional, and is omitted for a rendered type: the platform reads
  its own layout server-side, and a second projection in a browser would be a worse copy of one that
  already runs without one.

## What a plugin gained

Three things, each of which existed as an unstated dependency of the two views being in the shell.

**`platform.api` in the manifest, and `ctx.core.request`.** A list of path prefixes on the platform's
own API that this plugin's frontend may call.

```jsonc
"platform": { "api": ["/api/workflows"] }
```

The **shell** makes the request, with the shell's access token; the token never crosses into plugin
code, and the server applies `requirePermission` exactly as it does for a click in the shell's own UI.
So this is not authority a frontend did not already have — it is _reach_, and the reach is declared.
What a bundle can touch is readable in its manifest instead of discoverable by watching the network
tab, and anything outside the prefixes is refused in the shell rather than sent.

It is deliberately not a general HTTP client and not a way to reach another origin (D4 is unchanged).
It exists for the case this ADR is about: a plugin drawing a **platform** feature has to be able to
ask the platform about it.

**`ctx.ui.icon(name)`.** The glyph for a lucide name, resolved by the shell. `ui.containerIcon`
already answered "what does the shell draw for this container"; this answers "draw me a `bell`". It
is for icons a plugin learns at runtime — the workflow picker draws thirty step types whose icons
arrive with the server's catalogue — where importing lucide would bundle all ~1600 of them.

**`ctx.ui.corner(button)`.** A round button floating over the bottom right corner of the panes, above
anything a plugin has `reserve`d (ADR 0016). That corner is where this product puts the one thing it
wants within reach from anywhere, and the agent's button has always been in it. It was, in the end,
the whole of what made "the chat must be in the shell" true. Buttons are drawn in the shell's style,
not the bundle's: the corner is the product's, and a corner of mismatched circles reads as a page
decorated by four people.

## What did not change

- **The runners.** The workflow job, the agent's turn runner, the trigger subscriptions, the
  operation registry and its risk classes are all still the platform's, still server-side, still the
  only things holding the user's full authority (§2.4.3, ADR 0035).
- **The isolation.** A plugin view is mounted in a shadow root with adopted stylesheets like every
  other, which is a _tightening_ for these two: the canvas used to run in the shell's own DOM.
- **D4.** Nothing here lets a plugin's browser code reach an external origin.

## What this cost, and the traps in it

A view moving into a bundle stops being able to import the shell. Three consequences worth writing
down, because each of them was found by looking at a screenshot rather than by a type error:

- **The shell's components have to travel.** `SchemaFields`, `ContainerField`, the JSON-schema form
  model and `RelativeTime` moved into `@note/ui` (ADR 0026). `ContainerField` no longer imports the
  picker: it takes a `ContainerPicking` — pick one, and what is this id called — which the shell
  answers with its dialog and a plugin answers with `ctx.ui.pickContainer`.
- **reka's context does not cross a bundle.** A plugin bundles its own copy of reka-ui, so its
  `TooltipProvider` injection key is a different `Symbol` from the shell's: `RelativeTime` threw while
  rendering and took the whole view down with it. It uses `data-tip` now, which is what ADR 0018 says
  and is why ADR 0018 exists. **Any shared component using a provider-based primitive has the same
  problem.**
- **A plugin's stylesheet has to opt in to Tailwind.** Without `@import "@note/ui/plugin.css"` and
  `@source "./"` a bundle emits no utilities of its own and silently borrows whatever the shared
  component sheet happens to contain — which is most of what a template uses. The canvas rendered;
  the toolbar sat _below_ it, because `left-2` existed and `top-2` did not.

## The remaining core view

`document.section` (ADR 0011), on a different argument that does hold: the platform **derives** those
rows itself, in `DocumentProjection`, with no browser. A type whose containers the server creates from
somebody else's text cannot depend on a bundle being installed to be readable — uninstalling the
document plugin would take a third of a tree with it.
