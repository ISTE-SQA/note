# The agent

[**`operations.md`**](operations.md) is the reference: every operation in the product, per container
type, with what it does and whether the assistant may do it without asking. One document — start
there and stay there.

Where the code is:

| Path                                     | What it holds                                                |
| ---------------------------------------- | ------------------------------------------------------------ |
| `packages/server/src/agent/operations/`  | The registry and the operations themselves                   |
| `packages/server/src/agent/skills/`      | The platform's own skills, and the index in the prompt       |
| `packages/server/src/agent/approvals.ts` | Stopping on a person, and remembering that they said yes     |
| `packages/server/src/agent/runtime.ts`   | The turn: rounds, the gate in front of every call, streaming |
| `packages/server/src/containers/text.ts` | The projection door — what a container's text is             |
| `packages/protocol/src/risk.ts`          | The four classes, and the backstop for send-shaped verbs     |

The decisions behind it:

- [ADR 0009](../adr/0009-a-chat-is-a-container-and-a-turn-is-a-durable-job.md) — the chat is a container; the agent acts as the user
- [ADR 0035](../adr/0035-what-the-agent-may-do-and-where-it-is-asked.md) — risk classes, the two modes, and approval
- [ADR 0036](../adr/0036-a-containers-text-is-its-plugins-answer.md) — how the server reads a container's text
- [ADR 0037](../adr/0037-a-workflow-is-a-typed-graph-over-the-agents-operations.md) — workflows, proposed
- [ADR 0057](../adr/0057-the-assistant-writes-workflows-and-learns-how-from-skills.md) — skills: how, from whoever owns the thing
