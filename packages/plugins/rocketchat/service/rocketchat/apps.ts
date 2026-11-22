/**
 * The Apps-Engine half of an account (ADR 0230, ADR 0231): a press on something an app drew, a press or
 * a submit inside a form it opened, and the slash commands — listed, translated and run.
 *
 * A module of its own because it is a protocol apart from the chat's: its own router
 * (`/api/apps/…`), its own answer (`UiAnswer`), and its own strings (`apps/languages`).
 * `RocketChatSource` keeps the public methods and hands each to the function here.
 */
import type { ChatInteraction } from "../source.js";
import { randomUUID } from "node:crypto";
import { readAnswer, type UiAnswer } from "../../src/lib/uikit.js";
import { readableDescription, type ChatCommand } from "../../src/lib/commands.js";
import type { RocketChatRest } from "./rest.js";

/** A press inside a form an app opened, as {@link sendViewAction} sends it. */
export interface ViewActionRequest {
    appId: string;
    viewId: string;
    roomId: string;
    blockId: string;
    actionId: string;
    value: string | undefined;
    triggerId: string;
}

/** A form being submitted, as {@link sendViewSubmit} sends it. */
export interface ViewSubmitRequest {
    appId: string;
    viewId: string;
    state: Record<string, Record<string, string | string[]>>;
    triggerId: string;
}

/** A slash command to run in a room, as {@link runSlashCommand} sends it. */
export interface CommandRequest {
    command: string;
    params: string;
    roomId: string;
    threadId?: string;
    triggerId: string;
}

/** A press on something an app drew in a message (`RocketChatSource.interact`), and the app's answer. */
export async function sendInteraction(rest: RocketChatRest, request: ChatInteraction): Promise<UiAnswer> {
    return uiInteraction(rest, request.appId, {
        type: "blockAction",
        actionId: request.actionId,
        triggerId: request.triggerId ?? randomUUID(),
        payload: { blockId: request.blockId, value: request.value },
        container: { type: "message", id: request.messageId },
        rid: request.roomId,
        mid: request.messageId
    });
}

/** A press inside an app's form (`RocketChatSource.viewAction`), and the app's answer. */
export async function sendViewAction(rest: RocketChatRest, request: ViewActionRequest): Promise<UiAnswer> {
    return uiInteraction(rest, request.appId, {
        type: "blockAction",
        actionId: request.actionId,
        triggerId: request.triggerId,
        payload: { blockId: request.blockId, value: request.value },
        container: { type: "view", id: request.viewId },
        rid: request.roomId
    });
}

/** An app's form submitted (`RocketChatSource.submitView`), and the app's answer. */
export async function sendViewSubmit(rest: RocketChatRest, request: ViewSubmitRequest): Promise<UiAnswer> {
    return uiInteraction(rest, request.appId, {
        type: "viewSubmit",
        actionId: "",
        triggerId: request.triggerId,
        payload: { view: { appId: request.appId, type: "modal", id: request.viewId, state: request.state } },
        viewId: request.viewId
    });
}

/**
 * Tells an app something happened to what it drew — the one door every press and submit goes through.
 *
 * Not under `api/v1`: the Apps-Engine has its own router at `/api/apps/ui.interaction/:appId`,
 * authenticated by the same two headers (read from 8.8.1's `useMessageBlockContextValue`).
 * `triggerId` is the client's own id for the gesture — an app that answers by opening a form names
 * it back — so a fresh one per gesture is the contract.
 *
 * A 500 is the app failing or not being there. An app that is not installed answers `Cannot read
 * properties of undefined`, which is said as what it means; anything else is the app's own error.
 */
async function uiInteraction(rest: RocketChatRest, appId: string, body: Record<string, unknown>): Promise<UiAnswer> {
    const response = await rest.request(`api/apps/ui.interaction/${encodeURIComponent(appId)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
    });
    // A body that is not JSON says nothing: a refusal falls back to its status, an answer to no answer.
    const answer = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
    if (!response.ok) {
        const said = typeof answer?.error === "string" ? answer.error : "";
        // What 8.8.1 answers when no app by that id is installed and enabled: a TypeError from
        // its own dispatcher, which reads as a fault in Note if it is shown as it comes.
        if (/Cannot read properties of undefined/.test(said)) {
            throw new Error("That app is not installed or not enabled on the RocketChat server.");
        }
        throw new Error(
            said
                ? `The app ran into an error: ${said}`
                : `The app did not answer (RocketChat answered ${response.status}).`
        );
    }
    return readAnswer(answer);
}

/** The slash commands this account can run (`RocketChatSource.commands`), descriptions translated. */
export async function listCommands(rest: RocketChatRest): Promise<ChatCommand[]> {
    const raw: Record<string, unknown>[] = [];
    for (let offset = 0; offset < 1000;) {
        const page = await rest.call<{ commands?: Record<string, unknown>[]; total?: number }>(
            `commands.list?count=200&offset=${offset}`
        );
        const commands = page.commands ?? [];
        raw.push(...commands);
        offset += commands.length;
        if (commands.length === 0 || offset >= (page.total ?? 0)) {
            break;
        }
    }
    let languages: Map<string, Record<string, string>> | undefined;
    if (raw.some((entry) => typeof entry.appId === "string")) {
        // best-effort: without the apps' strings their commands are listed without descriptions.
        languages = await appLanguages(rest).catch(() => undefined);
    }
    const translate = (value: unknown, appId: string): string | undefined => {
        const text = typeof value === "string" ? value.trim() : "";
        const prefix = `app-${appId}.`;
        if (appId && text.startsWith(prefix)) {
            return languages?.get(appId)?.[text.slice(prefix.length)] || undefined;
        }
        return readableDescription(text);
    };
    return raw.flatMap((entry) => {
        const command = typeof entry.command === "string" ? entry.command : "";
        if (!command || entry.clientOnly === true) {
            return [];
        }
        const appId = typeof entry.appId === "string" ? entry.appId : "";
        const params = translate(entry.params, appId);
        const description = translate(entry.description, appId);
        return [
            {
                command,
                ...(params ? { params } : {}),
                ...(description ? { description } : {}),
                ...(appId ? { appId } : {})
            }
        ];
    });
}

/** Each installed app's strings, in English where it has them. */
async function appLanguages(rest: RocketChatRest): Promise<Map<string, Record<string, string>>> {
    const response = await rest.request("api/apps/languages");
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined); // best-effort: a body nobody reads
        throw new Error(`RocketChat answered ${response.status} for apps/languages`);
    }
    const answer = (await response.json()) as { apps?: { id?: string; languages?: Record<string, unknown> }[] };
    const found = new Map<string, Record<string, string>>();
    for (const app of answer.apps ?? []) {
        const languages = app.languages ?? {};
        const strings = (languages.en ?? Object.values(languages)[0]) as Record<string, unknown> | undefined;
        if (app.id && strings && typeof strings === "object") {
            found.set(
                app.id,
                Object.fromEntries(
                    Object.entries(strings).filter((entry): entry is [string, string] => typeof entry[1] === "string")
                )
            );
        }
    }
    return found;
}

/** Runs a slash command in a room (`RocketChatSource.runCommand`); a refusal throws in RocketChat's words. */
export async function runSlashCommand(rest: RocketChatRest, request: CommandRequest): Promise<void> {
    const response = await rest.request("api/v1/commands.run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            command: request.command,
            params: request.params,
            roomId: request.roomId,
            ...(request.threadId ? { tmid: request.threadId } : {}),
            triggerId: request.triggerId
        })
    });
    if (!response.ok) {
        // A body that is not JSON says nothing, and the refusal is told by its status instead.
        const answer = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
        const said = typeof answer?.error === "string" ? answer.error : "";
        throw new Error(said || `RocketChat did not run /${request.command} (${response.status}).`);
    }
    await response.body?.cancel().catch(() => undefined); // best-effort: a body nobody reads
}
