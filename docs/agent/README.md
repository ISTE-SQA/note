# The agent

| File                             | What it is                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [`operations.md`](operations.md) | **Start here.** Every operation in the product, per container type, with what it does and whether the assistant may do it. |
| [`audit.md`](audit.md)           | What ships today, read off the code on 2026-08-19. The baseline the design in `operations.md` moves away from.             |

The decisions behind it:

- [ADR 0009](../adr/0009-the-agent-chat-is-a-container.md) — the chat is a container; the agent acts as the user
- [ADR 0035](../adr/0035-what-the-agent-may-do.md) — risk classes, the two modes, and approval
- [ADR 0036](../adr/0036-a-containers-text-is-its-plugins-answer.md) — how the server reads a container's text
- [ADR 0037](../adr/0037-a-workflow-is-a-graph-over-the-same-operations.md) — workflows, proposed
