import type { Completion, CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";
import type { ChatCommand } from "./commands";

/**
 * `/` at the start of a message offers the server's slash commands (ADR 0231) — `/poll`, `/topic`,
 * `/kick` — in the composer's one completion menu, beside the editor's own (`/table`, `/embed`).
 *
 * Only at the very start: RocketChat runs a message as a command only when it begins with one
 * (`commandIn`), so offering `/kick` in the middle of a sentence would offer text. Picking one writes
 * `/poll ` and leaves the caret after the space, where the composer's hint line takes over and says
 * what Enter will do.
 *
 * Above the editor's own commands, because at the start of a chat message a slash is far more often
 * RocketChat's than a heading's: a host's completions come first in the menu (`slash.ts`). Not a
 * `section`: CodeMirror ranks every sectioned option below the unsectioned ones, which would put the
 * server's commands under the editor's thirteen.
 */
const TYPED = /^\/([\w.-]*)$/;

/** Completion of the server's slash commands at the start of a composer. */
export function chatCommandCompletions(list: () => readonly ChatCommand[]): CompletionSource {
    return (context: CompletionContext): CompletionResult | null => {
        const commands = list();
        if (commands.length === 0) {
            return null;
        }
        const typed = TYPED.exec(context.state.sliceDoc(0, context.pos))?.[1];
        if (typed === undefined) {
            return null;
        }
        const options = commandOptions(commands, typed);
        return options.length === 0 ? null : { from: 0, filter: false, options };
    };
}

/** The commands a typed prefix finds: by name first, then by words in the description. */
export function commandOptions(commands: readonly ChatCommand[], typed: string): Completion[] {
    const query = typed.toLowerCase();
    const scored = commands.flatMap((command) => {
        const name = command.command.toLowerCase();
        const rank = name.startsWith(query)
            ? 0
            : name.includes(query)
              ? 1
              : command.description?.toLowerCase().includes(query)
                ? 2
                : -1;
        return rank < 0 ? [] : [{ command, rank }];
    });
    scored.sort((a, b) => a.rank - b.rank || a.command.command.localeCompare(b.command.command));
    return scored.map(({ command }) => ({
        label: `/${command.command}`,
        displayLabel: command.params ? `/${command.command} ${command.params}` : `/${command.command}`,
        ...(command.description ? { detail: command.description } : {}),
        apply: `/${command.command} `,
        type: "chat-command"
    }));
}
