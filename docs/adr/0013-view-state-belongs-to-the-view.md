# 0013 — View state belongs to the view

- **Status:** superseded by [0008](0008-a-workspace-layout-is-one-document-saved-on-purpose.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-13

## Context

Opening a second pane below an existing one wiped what was in the first: a half-written prompt in the
agent's composer, the mail a folder had open beside its list, the scroll offset of both.

Nothing about those views changed. The cause is structural, and it is not a bug in any of them. The
pane layout is a tree (ADR 0008) rendered recursively, so a leaf that becomes a split is a _different
shape_ at that position: `LayoutNode` switches from rendering `EditorPane` to rendering a
`ResizablePanelGroup` whose children include the pane that was there. Vue cannot preserve a component
instance across that — the vnode at that position has a different type, so the subtree is unmounted
and a new one is mounted. The pane id and the tab id are unchanged throughout; every `ref` inside the
components is not.

The same tear-down happens on three other ordinary gestures: dragging a tab into another pane, closing
a pane so its sibling is promoted, and a tab falling out of the pane's six-instance window
(`EditorPane.liveTabs`) and coming back.

Two kinds of state live in these views and only one of them survived:

- **The container.** Shared, durable, synchronised — in Postgres, in a CRDT, and re-fetched by the new
  instance. It was never at risk.
- **What the view is doing.** One person, one window, this moment: a draft, a selection, a filter, a
  scroll offset. It lived in `ref`s inside components, and so it lived exactly as long as the
  components did.

## Options

1. **Stop the components being rebuilt.** Mount every live tab once, in a stable pool at the root, and
   `<Teleport>` its DOM into whichever pane slot it belongs to. Component instances then survive any
   layout change. It is the most complete fix and the most invasive: the pane's live-instance policy
   moves into a store, teleport targets have to be re-resolved when a pane remounts (Vue holds the
   resolved element, and that element is exactly what a remount replaces), and moving a subtree in the
   DOM still resets scroll offsets and reloads any iframe inside it. Rejected **for now**, not on
   principle — see "Consequences".

2. **Persist the state to the layout document.** It is already synchronised and already survives a
   reload. Wrong on both counts: a half-typed sentence is not something to store on a server or to
   share between machines, and every keystroke would dirty a document that is PATCHed on a debounce.

3. **Keep the state outside the components, keyed by the view.** The components go on being rebuilt;
   what they were doing does not live in them any more. In memory, dropped when the view closes.

## Decision

**Option 3.** `packages/client/src/state/view-state.ts` holds a map of _view key_ → named `Ref`s. A
component asks for what it needs and uses it exactly like a local ref:

```ts
const text = viewScope(tabViewKey(tabId)).ref("draft", "");
```

The next instance of that component is handed the same ref rather than a new one, so being rebuilt
costs it nothing.

- **Keys are views, not containers.** `tab:<id>` for a tab, `pane:<id>` for what a pane shows without
  one (an empty pane's start page). The same document open in two panes is two views and scrolls
  independently.
- **Embeds nest under their host**: `tab:<id>/<containerId>`, resolved by walking out through the
  shadow roots from the embedded element, the same walk `UiApi.embed` already does to stop a document
  embedding itself. A mail thread read in a folder's reading pane keeps its own state, and loses it
  when the tab does.
- **Plugins get it as `ctx.view`** (`ViewStateApi` in `@note/plugin-api`), because a plugin's view is
  rebuilt for exactly the same reasons and has exactly the same problem.
- **Released with the view.** The layout store recomputes the live set of tabs and panes after every
  mutation and drops the rest; a cap of 400 scopes is a backstop against a key that never closes.
- **Never persisted.** A reload is a new session. This is about surviving a re-render, not a restart.

## Consequences

What a view keeps is now a decision each view makes, and it has to make it: a `ref` in a component is
still a `ref` in a component, and the next thing somebody adds will be lost on a split unless they
reach for `ctx.view`. The rule of thumb is the definition above — if it is what the _user is doing_
rather than what the container _is_, it belongs in the view scope.

It does not make a rebuild free. CodeMirror's undo history, an iframe's loaded document and anything
else held in a live DOM node still go, so a document editor being split still loses its undo stack.
Option 1 is the answer to that, and this decision does not close it off: view state would still be
right afterwards, because instances are also torn down for reasons a teleport cannot prevent — the
live-instance window, and a tab dragged into another view group.
