# ADR 0093 — A skill is _how_, and whoever owns the thing writes it

- **Status:** superseded by [0057](0057-the-assistant-writes-workflows-and-learns-how-from-skills.md), which absorbed it on 2026-09-26
- **Date:** 2026-08-29
- **Follows:** [ADR 0035](0035-what-the-agent-may-do.md) — the classes decide what may run; nothing
  here touches them
- **Follows:** [ADR 0050](0050-what-the-assistant-remembers.md) — the precedent for prose in the
  system message, and its warning about length
- **Closes:** the half of [ADR 0057](0057-the-assistant-writes-a-workflow.md) that ADR left open
- **Proposal:** [`docs/proposals/a-skill-is-how-and-the-plugin-writes-it.md`](../proposals/a-skill-is-how-and-the-plugin-writes-it.md)

## Context

Reported on 2026-08-29:

> the agent had considerable issues with e.g. creating a workflow, as it first needed to look at
> examples to understand how stuff works

ADR 0057 built the door — `list_workflow_steps` and `write_workflow` — and closed with "the knowledge
was never the missing part; the door was." That was true on 2026-08-21, when both models designed a
correct five-step graph in prose and had nowhere to put it. It is now the other way round.

**The system prompt already contained skills.** `instructions` in `prompt.ts` was 4 KB of fixed text
and eight lines of it were a workflow recipe; `Remembering:` beneath it was the same thing again for
`remember`. Both were sent to every conversation in the product, whether it was about a workflow or
about what somebody wrote down on Tuesday, and the only party who could add a third was us.

**Everything else was patched into one operation's description, one sentence at a time**, and the
repository records both that it works and that it had run out:

- `analyze`'s catalogue description is two-thirds a warning about `schema` deciding the output ports.
- `settable()` exists in `operations/workflows.ts` with a comment recording what happened without it —
  "a model that could not see it asked for JSON in the prompt instead, wired `value.urgent`, and built
  a branch that could never fire".
- `rootsBlock` documents an agent that guessed `""`, then `"root"`, and gave up.

A description is attached to one operation, is sent every turn whether or not that operation is
called, and cannot say anything about the operation _after_ it. Every recipe worth writing is a
sequence.

**And the knowledge existed, addressed to us.** `plugins/mail/manifest.ts` is 22 KB, most of it doc
comments explaining precisely what a model gets wrong: that a mail is a conversation from the first
one, that recipients are fields rather than body text, that `text` is the projection and not the MIME.
The `mail-draft` comment even records the measurement — eight tool calls looking for a door, then
`To: bob@example.com` written as the first line of the message.

## Decision

1. **A skill is a declaration**, `skills[]` on the plugin manifest beside `triggers`: an `id`, a
   `name`, a one-line `description` saying _when to use it_, a markdown `body` capped at 8 KB, and an
   optional `when`. The platform declares its own in `agent/skills/platform.ts`, through the same
   registry — so `Workflows:` and `Remembering:` left `instructions` and became the first two skills
   rather than staying special cases the mechanism has to be explained around.

2. **The body lives in the manifest**, not behind the asset proxy. The manifest is already fetched
   once at install, validated and stored, so a skill is versioned with the plugin that wrote it and is
   never fetched while a turn is in flight — and `plugins/assets.ts` is deliberately hardened against
   serving markup from this origin, which is the wrong end of that decision to be arguing with.

3. **Two levels.** `skillsBlock` puts one line per skill in the system message — because a skill
   nobody knows exists is never read, and because a line is cheaper than the round it saves, which is
   the trade `rootsBlock` already makes. `read_skill` hands over the body, as an ordinary `read`
   operation: gated by the registry, visible in the transcript, and available inside a workflow's
   `agent` step with no second mechanism.

4. **One operation, not two.** A `list_skills` would spend a round fetching what the model was handed
   before it was asked anything. `maxIndexed` is 40, and a truncated index **says so** — a skill
   silently missing from the list is a feature the assistant has silently forgotten.

5. **`when.containerTypes` marks a line; it never loads a body.** A skill that loads itself is a
   longer system message with extra steps.

6. **A skill teaches and does not permit.** Nothing in a body reaches the gate — `riskOf`,
   `scopedOperations`, the per-call scope check and the one ACL guard all decide exactly what they
   decided before. A page saying "you may send mail" changes nothing: `mail.send` is `humanOnly`, so
   there is no tool. Bodies are fenced and attributed when handed over, and a body must not restate a
   class, a permission or a limit — those are facts with one home each, and `manifests.test.ts`
   enforces it.

7. **`Operation.platformOnly`**, read by `workflows/scope.ts` and nothing else. Its rule for a
   confined agent step is that an operation with no container-valued argument is dropped, because
   there is nothing to check — right for `remember`, wrong for the two operations that answer about
   the _instance_ rather than about anybody's things. `read_skill` and `list_workflow_steps` carry it.
   A confined step is the one running with nobody watching; it is the one that most needs to look
   something up.

8. **A skill is checked, because it fails silently.** A body naming a renamed step produces a refusal
   inside a turn, about the step, hours later, never mentioning the page that sent the model there.
   So `manifests.test.ts` checks that every `trigger:` a body names is declared and that every worked
   example is valid JSON, and `workflows.integration.test.ts` feeds the platform skills' examples
   through `readSpec` and `build` — the same two functions `write_workflow` calls — against a real
   catalogue, and requires the result to plan with no problems at all.

## Consequences

- **Two defects were found by writing the check**, before any of this ran against a model. The mail
  example's body contained real newlines inside a JSON string, so the one worked example of a draft
  was not parseable. And the platform example wired an operation's constant into `config`, where it is
  stored and never read: a port constant lives in `config.bindings`. `write_workflow`'s own
  description said "`config` fills in … an operation's arguments" and was **wrong**, which is a
  sentence that has been in the product since ADR 0057 and could only be discovered by running one.
- **Measured on the running instance**, with seven skills installed: `instructions` went from 4,236 to
  3,067 characters (~1,059 → ~766 tokens) and the index costs 1,306 characters (~327). So every
  conversation pays about **34 tokens more than before** and has ~15 KB of instructions — roughly
  3,700 tokens — reachable in one call. At the 40-skill cap the index is about 600 tokens.
- Seven skills ship: two platform (build a workflow, keep something for later), two mail (write a
  reply, when a mail arrives), and one each for calendar, table and mediawiki.
- The `agent` step's prompt (`agentSystemPrompt`) gets the index too. It has no roots block, no memory
  and no context, and it is the caller with nobody to ask and a fixed number of rounds — a page read
  in round one is cheaper there than anywhere else in the product.
- **Not built:** a skill a _person_ writes. A `skill` container type in their own tree is the obvious
  next thing and has different trust, different versioning and different failure modes; it should be
  argued on its own. Nor is there an override: an admin who disagrees with a plugin's page cannot
  replace it.
