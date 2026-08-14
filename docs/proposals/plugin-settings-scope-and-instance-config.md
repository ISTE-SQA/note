# Proposal — per-user plugin settings, and settings that belong to one container

- **Status:** implemented 2026-08-15 — `server: a plugin setting can belong to a user…` and `client: a setting can point at another container…`
- **Date:** 2026-08-14

## What is there now

The platform already distinguishes two levels, and the naming is honest about it:

- **Plugin settings.** The manifest may declare `settings: { schema }`; the values live in
  `plugin.settings jsonb` — **one row per plugin for the whole installation** — and are written by
  `PATCH /api/plugins/:id`, which is `requireAdmin`. `ctx.settings` is documented in
  `plugin-api/context.ts:253` as "This plugin's **instance** settings", so the word is already there.
- **Container configuration.** A container _type_ may declare `configSchema`, with `secrets` naming
  which properties are credentials (ADR 0010); the values live in `container.config` per row, and
  `ConfigureContainerDialog.vue` renders the schema through `lib/json-schema-form.ts`.

What is missing is the level in between: **a setting that is mine rather than the installation's.**
There is no per-user storage of any kind — `user` has id, email, display name, role, password hash,
TOTP and `disabled_at`.

## Part 1 — plugin settings that belong to a user

Today every plugin setting is an admin decision applied to everybody. That is right for "which IMAP
host does this installation trust" and wrong for nearly everything a person would call a setting.

**Proposal: a manifest declares up to two schemas, and they are disjoint.**

```ts
settings: {
    schema?: JsonSchema,      // instance-wide, admin-only — as today
    userSchema?: JsonSchema    // per user, edited by that user
}
```

Disjoint rather than an override chain: "the admin set it, I changed it, the admin changed it again"
is a merge rule nobody can predict from the UI, and two clearly-labelled groups of fields need no rule
at all.

**Storage: a table, not a jsonb key on `user`.**

```
plugin_user_setting (user_id, plugin_id, settings jsonb, primary key (user_id, plugin_id))
```

The sibling chats proposal wants a `user.settings jsonb` for _platform_ preferences, and this could
have been a key inside it. A table is better here for one concrete reason: **uninstalling a plugin
must take its settings with it**, which a foreign key with `on delete cascade` does for free and a
jsonb blob leaves orphaned forever. It also keeps a per-request `user` read from carrying every
plugin's settings for a page that mounts none of them.

**Runtime.** `ctx.settings` keeps its meaning — instance settings — and gains a sibling
`ctx.userSettings`, reactive in the same way. The asymmetry to respect is that a **frontend** runs in
the browser _as_ a user, so its own settings are simply there; a **service** (mail, RocketChat,
MediaWiki) acts across users, so it must ask for a given user's settings explicitly through the plugin
API and get an ACL-checked answer, never a bulk export.

**Credentials stay out.** `secrets` is per-container by ADR 0010 and should not be quietly extended to
per-user plugin settings; a user-level credential is an account, and accounts are containers here (the
mail account is the precedent). Worth stating so nobody adds `password` to a `userSchema`.

**UI.** The settings dialog already has a plugin section per plugin (`PluginSettingsForm.vue`). It
grows two groups where both schemas exist: "For everyone" (disabled unless admin) and "For you".

## Part 2 — which icon a plugin's type uses

The request was "customizability for icons the plugins use", and this is the interesting constraint:
**a type descriptor comes from the manifest, and the manifest is replaced wholesale** every time the
plugin is refreshed or upgraded (`registry.ts` rebuilds the map from `plugin.manifest` on each
`ready()`). So an override written into the manifest would not survive an upgrade, and an override is
a preference anyway.

**Proposal: a per-user map of type → icon, stored in the user's platform settings**, not the plugin's:

```
typeIcons: { "mail-message": "inbox", "calendar-event": "clock" }
```

It belongs to the platform rather than to the plugin because the _shell_ draws those icons — in the
tree, the tab strip, the search results and the "New…" menu — and because a user may want to restyle a
type whose plugin declares no `userSchema` at all.

Resolution is the three-layer order from the appearance proposal: the row's own `container.icon`, then
this map, then the descriptor. Colour could follow the same shape later (`typeColors`), but there is no
request for it yet and the map is easy to extend.

## Part 3 — the mail account's calendar: a setting on one container

The instinct in the request is right, and the platform already has the mechanism for it: **this is
container configuration, not a plugin setting.**

- A plugin setting would mean one calendar for the whole installation, which is wrong the moment two
  people have accounts.
- A _user_ setting would mean one calendar for all of my accounts, which is wrong the moment I have a
  work account and a personal one.
- **The mail account container is the instance**, it already carries a `configSchema` (host, port,
  credentials), and adding `calendarId` to it is one property in a schema that is already rendered.

### What has to be built for it

The field is a **reference to another container**, and the form renderer has no such field kind —
`json-schema-form.ts` supports `string`, `number`, `integer`, `boolean` and scalar `enum`, and marks
everything else `unsupported`. A raw `string` would render a text box asking a person to type a uuid.

**Proposal: one new field kind, `container`, selected by a schema annotation.** There is no `x-note-*`
convention in the codebase yet, so this establishes one:

```json
"calendarId": {
    "type": "string",
    "title": "Add invitations to",
    "x-note-container": { "type": "calendar" }
}
```

- `json-schema-form.ts` gains a `container` kind carrying the wanted type.
- The dialog renders `ContainerPickerDialog` filtered to that type — a component that already exists —
  instead of an `Input`.
- The stored value stays a plain id string, so nothing about `container.config` changes.

This is worth doing as a platform field kind rather than a mail special case: "point this container at
that one" is a question a calendar, a literature library and a chat will all ask, and the alternative
is each plugin shipping its own picker inside its own settings component.

### Three details that will otherwise bite

- **A cross-plugin reference is a soft dependency.** Mail naming a `calendar` type is fine while the
  calendar plugin is installed and awkward when it is not. The picker must degrade to "no calendars
  yet" rather than an empty control with no explanation, and the mail service must treat an unset or
  unresolvable `calendarId` as "do not file invitations", not an error. This is different from the
  containment case, where two manifests must name each other (`contains` here, `creatableIn` there);
  a reference needs no reciprocity.
- **Permission is checked at use, not at pick.** A calendar can be shared today and unshared tomorrow,
  so the mail service writing an event goes through the one ACL guard on the writing user's behalf and
  fails quietly if that has changed.
- **The agent must not gain a way to send.** Filing an invitation into a calendar is a write to a
  container, which is allowed; it must not become a path to replying to the organiser, which §4.5 of
  the spec forbids.

## Consequences

**Three levels, each with an owner.** Instance settings are the admin's, user settings are the
person's, container configuration is the thing's. Every future "where should this setting live"
question has an answer, and the mail-calendar case shows how to pick.

**One new field kind unlocks a family of features.** Anything that points at another container gets a
picker for free.

**`user.settings` and `plugin_user_setting` are different tables on purpose** — platform preferences
outlive plugins, plugin preferences do not.

**Migration is nil.** Every part is additive: a manifest without `userSchema` behaves exactly as
today, a type without `x-note-container` renders exactly as today, and an empty `typeIcons` map is the
current appearance.
