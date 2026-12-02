/**
 * RocketChat's slash commands (ADR 0231): which a server has, and whether a draft is one.
 *
 * A message that begins with `/poll` is not a message. RocketChat's own client sees the slash, looks
 * the word up in the server's commands and **runs** it (`commands.run`) instead of posting it; an
 * app's command usually answers by opening a form (`surface.ts`). The list is mirrored onto the
 * server container by the service (`commands`, from `commands.list`), because the browser cannot ask
 * a host on another origin, and both halves read it through {@link readCommands}.
 *
 * A word after a slash that the server does not know is text, which is what RocketChat does too:
 * `/shrug` is drawn by RocketChat's client and is not in the list as something to run (`clientOnly`),
 * and `/etc/hosts` is a path somebody is talking about.
 */

import { list, record, str } from "./uikit";

export interface ChatCommand {
    /** Without the slash. */
    command: string;
    /** What it takes, in RocketChat's words — `@username`, `#channel`, "Type your question". */
    params?: string;
    description?: string;
    /** The app behind it, when an app registered it. Its commands are the ones that open forms. */
    appId?: string;
    /** The title of its form, once somebody has opened it on this server (`forms`). */
    formTitle?: string;
    /** The key of that form's first text field — what the form asks first, the poll's question. */
    formLead?: string;
}

/** The commands mirrored onto a server container, read leniently. */
export function readCommands(config: Record<string, unknown> | null | undefined): ChatCommand[] {
    return list(config?.commands).flatMap((entry) => {
        const raw = record(entry);
        const command = str(raw?.command);
        if (!command || !/^[\w.-]+$/.test(command)) {
            return [];
        }
        const params = str(raw?.params);
        const description = str(raw?.description);
        const appId = str(raw?.appId);
        const known = record(record(config?.forms)?.[command]);
        const formTitle = str(known?.title);
        const formLead = str(
            record(list(known?.fields).find((field) => ["text", "multiline"].includes(str(record(field)?.kind))))?.field
        );
        return [
            {
                command,
                ...(params ? { params } : {}),
                ...(description ? { description } : {}),
                ...(appId ? { appId } : {}),
                ...(formTitle ? { formTitle } : {}),
                ...(formLead ? { formLead } : {})
            }
        ];
    });
}

/**
 * The form the agent drafted on a draft (ADR 0231), not opened yet: its `command`, or — as drafts made
 * before that field said it — a text that is nothing but an app's command line, with `answers`. Such a
 * draft is the form, as one opened is: the composer draws it as a card, and opening it runs the line.
 */
export function draftedCommand(
    config: Record<string, unknown> | null | undefined,
    text: string,
    commands: readonly ChatCommand[]
): CommandCall | undefined {
    const line = typeof config?.command === "string" ? config.command : config?.answers ? text : "";
    const call = line ? commandIn(line, commands) : undefined;
    return call?.command.appId && !call.rest ? call : undefined;
}

/** A draft that is a command: which one, and everything after it. */
export interface CommandCall {
    command: ChatCommand;
    /** The rest of the first line, as RocketChat passes it: one string, trimmed. */
    args: string;
    /**
     * What follows the first line — a message of its own, not the command's. RocketChat's client runs
     * the first line and throws the rest away without a word (measured on 8.9.0: `/poll A?` ⏎ `/poll B?`
     * runs one poll, "A?", and clears the box). Here the rest stays as a message, and a form the
     * command opens becomes a draft of its own beside it (ADR 0231): a form is the whole of a draft,
     * never a part of one.
     */
    rest: string;
}

/**
 * The command a draft's text runs, or nothing when it is a message.
 *
 * Only at the very start, and only a word the server has: RocketChat's client reads `^/(\S+)` the same
 * way. The comparison ignores case because RocketChat's does. Only the first line is the command's —
 * see {@link CommandCall.rest}.
 */
export function commandIn(text: string, commands: readonly ChatCommand[]): CommandCall | undefined {
    const trimmed = text.trim();
    const newline = trimmed.indexOf("\n");
    const line = newline < 0 ? trimmed : trimmed.slice(0, newline);
    const match = /^\/([\w.-]+)(?:\s+(.*))?$/.exec(line.trimEnd());
    if (!match) {
        return undefined;
    }
    const name = match[1]!.toLowerCase();
    const command = commands.find((candidate) => candidate.command.toLowerCase() === name);
    return command
        ? {
              command,
              args: (match[2] ?? "").trim(),
              rest:
                  newline < 0
                      ? ""
                      : trimmed
                            .slice(newline + 1)
                            .replace(/^\s*\n/, "")
                            .trimEnd()
          }
        : undefined;
}

/**
 * RocketChat's words for a built-in command, from the translation key it answers with.
 *
 * `commands.list` gives a built-in's description as a key into RocketChat's own translations —
 * `Ban_user_from_room` — and the file holding them is a megabyte nobody here should fetch. Most keys are
 * the sentence with underscores, so that is what they are read as; the ones that are not
 * (`Slash_Topic_Description`) are dropped rather than shown as a key. An app's keys are resolved by the
 * service from the app's own languages before they get here.
 */
export function readableDescription(value: string): string | undefined {
    const text = value.trim();
    if (!text) {
        return undefined;
    }
    if (!/^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+$/.test(text)) {
        return text;
    }
    if (/^Slash_|_Description$|_Params$/.test(text)) {
        return undefined;
    }
    const words = text.split("_").join(" ");
    return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}
