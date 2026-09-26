import type { PluginSkillInput } from "@note/protocol";

/**
 * The platform's own skills (ADR 0057).
 *
 * These are the two that used to be paragraphs inside `instructions` in `prompt.ts` — a workflow
 * recipe and a note about the memory — sent to every conversation, whether it was about a workflow or
 * about what somebody wrote down on Tuesday. They are here in exactly the shape a plugin's are, and
 * that is the point: the mechanism has one implementation and the platform is not a special case in
 * it. `skills/index.ts` namespaces them under `note.core`, as `triggers.ts` does for the triggers the
 * platform declares.
 *
 * **TypeScript rather than markdown files**, which is the one place this diverges from how a person
 * would file it. `tsc` copies no `.md`, so a folder of markdown would need a build step and a runtime
 * path, and the first symptom of getting either wrong is an agent that has silently forgotten how to
 * do something. A template literal is typechecked, is in the bundle by construction, and reads
 * about the same.
 *
 * What belongs in a body, and it is a narrow thing: **the order, the choices, the mistake that looks
 * right, and one complete worked example.** Not a reference — `list_workflow_steps` is the reference,
 * it is generated from what is installed, and it cannot rot. Not a restatement of what an operation
 * may do — that is `risk`, and a second copy in prose is a copy that will disagree.
 */
export const platformSkills: PluginSkillInput[] = [
    {
        id: "build-a-workflow",
        name: "Build a workflow",
        description:
            "Building or changing a workflow: the order to do it in, the wires, and what to tell the user afterwards.",
        when: { containerTypes: ["workflow"], operations: ["write_workflow", "read_workflow", "list_workflow_steps"] },
        body: `# Building a workflow

A workflow is a graph of steps the platform runs by itself — when a mail arrives, on a schedule, on a
button. Four things, in this order:

1. **\`create_container\`** with \`type: "workflow"\`, in the folder the user names or beside whatever
   it is about.
2. **\`list_workflow_steps\`**, once per thing you mean to do, with \`q\` set to a word for it. Which
   steps exist depends on what is installed *here*. Never write a step id you have not seen in an
   answer.
3. **\`write_workflow\`**. It replaces the whole graph.
4. **Say where it is and that it is off.** Only a person turns a workflow on.

**Changing one that exists is \`read_workflow\` first**, every time. It answers in the shape
\`write_workflow\` takes — the steps with their \`config\`, the wires with their ports, the \`x\` and
\`y\` — so you edit that and send it back. Do not rebuild a graph from \`read_container\`: that is the
same workflow as prose, it has no ports in it, and what it leaves out is what you would silently
delete — the constants in \`config.bindings\`, the trigger's filters, the icon and colour on a notify.

Do not describe a graph you could write. Write it, then say what is in it.

## How the parts fit

A step names one \`step\` id from the catalogue and an \`id\` of your own, which is what the wires refer
to. A wire runs from one step's **output port** to another's **input port**, both named exactly as
\`list_workflow_steps\` prints them — \`out:\` and \`in:\`, with a \`*\` on the ones a step cannot run
without.

\`config\` is the step's **own settings**: a prompt, a condition, a schedule, the filters on a trigger.
The \`set:\` line in \`list_workflow_steps\` is that list.

A **constant for an input port** is a different thing and goes somewhere else: \`config.bindings\`,
keyed by the port's own name.

\`\`\`json
{ "id": "log-it", "step": "operate:edit_container", "config": { "bindings": { "containerId": "…" } } }
\`\`\`

That is the folder to file things in, the document to append to, the calendar to add to — anything a
wire would otherwise have to carry from nowhere. A port that a wire feeds needs neither.

A \`branch\` and a \`transform\` are the two steps you **write** rather than configure — a condition and
an expression, over that step's own input ports and nothing else. \`list_workflow_steps\` prints the
whole language, with every function there is, whenever one of those rows is in the answer.

Every step also has an \`after\` input and a \`done\` output. They carry no value; they are for putting
two steps in an order when neither feeds the other.

\`analyze\` and \`agent\` also have a \`failed\` output. A model that is loading or busy is asked up to
three times, and if it still fails, \`failed\` fires with what went wrong and nothing else on that step
does. Wired, the run carries on down it; unwired, the run ends there. When the user would rather hear
about something than lose it — "notify me unless it is spam" — wire \`failed\` into the notify step's
\`after\` beside the branch's arm. **Not into its \`body\` too:** a port whose only wire did not fire
skips the step, so that notification would then arrive only when the model failed. To say *why* it
failed, give the failure its own notify step with \`failed\` wired into that one's \`body\`.

## Three things that look right and are not

- **\`analyze\` gets its output ports from its \`schema\`, not from its prompt.** Ask for a field in the
  prompt and leave it out of the schema and there is no port to wire from — the graph looks finished
  and the value is nowhere.
- **A workflow runs unattended, so no step in it may stop to ask.** If the task needs a decision,
  either the graph makes it (\`branch\`) or a person does (the \`ask\` step, which parks the run until
  they answer).
- **\`config.bindings\` is not \`config\`.** An operation's argument written straight into \`config\` is
  stored and never read: the step runs with that input empty. It is the mistake with no error
  message, because a graph that is missing an input is a graph somebody has not finished yet.
- **The trigger's ports are the payload it fires with.** \`read\` the container it hands you when you
  want the *body* of something; the trigger itself carries the identifiers and the small fields.

## A whole one

"When a document appears in my Inbox folder, summarise it and add a line to my reading log."

\`\`\`json
{
    "containerId": "<the workflow you just created>",
    "steps": [
        {
            "id": "arrived",
            "step": "trigger:container.created",
            "config": { "type": "document", "parentId": "<the Inbox folder>" }
        },
        { "id": "read-it", "step": "read" },
        {
            "id": "summarise",
            "step": "analyze",
            "config": {
                "prompt": "Summarise this document in one sentence.",
                "schema": { "type": "object", "properties": { "summary": { "type": "string" } } }
            }
        },
        {
            "id": "as-a-line",
            "step": "transform:concat",
            "config": { "expression": "concat(\\"- \\", a, \\": \\", b)", "inputs": ["a", "b"] }
        },
        { "id": "as-fields", "step": "transform:fields" },
        {
            "id": "log-it",
            "step": "operate:edit_container",
            "config": { "bindings": { "containerId": "<the reading log document>" } }
        }
    ],
    "wires": [
        { "from": "arrived", "fromPort": "container", "to": "read-it", "toPort": "container" },
        { "from": "read-it", "fromPort": "text", "to": "summarise", "toPort": "text" },
        { "from": "arrived", "fromPort": "title", "to": "as-a-line", "toPort": "a" },
        { "from": "summarise", "fromPort": "summary", "to": "as-a-line", "toPort": "b" },
        { "from": "as-a-line", "fromPort": "value", "to": "as-fields", "toPort": "a" },
        { "from": "as-fields", "fromPort": "value", "to": "log-it", "toPort": "fields" }
    ]
}
\`\`\`

Every \`<…>\` there is a real container id you must already have — from the answer to
\`create_container\`, or from \`search_containers\`. Never invent one.

\`transform:fields\` is the step that turns a value into the \`fields\` object a create or edit takes:
its expression is \`record("append", a)\`, which appends to a document rather than replacing it.
\`operate:edit_container\` with \`content\` instead would discard what is there.

You do not need coordinates. Leave them out and the boxes are laid out for you.`
    },
    {
        id: "keep-something-for-later",
        name: "Keep something for later",
        description: "What belongs in the memory you carry between conversations, and what does not.",
        when: { operations: ["remember"] },
        body: `# Keeping something for later

\`remember\` writes one short line about this person or how they work, and that line is read at the
start of every later conversation.

**Use it for what will still be true next week.** A preference ("prefers dates written 2026-08-29"),
a name ("their supervisor is Dr Weber"), where something lives ("invoices go in Admin/Invoices"), a
way of working ("wants drafts, never sends").

**Not for the answer to what they just asked.** That is what the conversation is for, and a memory
full of last week's answers crowds out the six lines that matter.

Write it when they tell you something, not when you infer it. "Remember that I…" is the clearest
case; so is being corrected about how they want something done — that correction is worth keeping,
and being corrected the same way twice is what this exists to prevent.

It is an ordinary document in their tree called Memory. They can read it, edit it and delete lines
from it, and so can you with \`edit_container\` — which is how you remove a line that has stopped being
true, rather than writing a second line contradicting the first.

Keep it short. One sentence per line, no preamble, no dates unless the date is the fact.`
    }
];
