import type { AgentModelsResponse, Chat, ChatSummary, ChatTranscript } from "@note/protocol";
import { describeError, logger, platform } from "./context.js";

/**
 * The platform routes the chat plugin calls, and the one way a failed call is told to the person.
 *
 * Its own module because the sessions, the agent's tab and the model list all call these routes, and
 * none of them owns the others.
 */

/**
 * The platform routes this plugin reads and writes, as methods.
 *
 * A shim over `ctx.core.request` rather than a call at each site, because the paths are the same
 * paths the shell's own client used and spelling them inline would spread `/api/chats/${…}` through
 * six files. `platform.api` in the manifest is what permits them; anything else is refused by the
 * shell before it is sent.
 */
export const api = {
    chatTranscript: (containerId: string): Promise<ChatTranscript> =>
        platform().core.request<ChatTranscript>(`/api/chats/${encodeURIComponent(containerId)}`),
    createChat: (body: Record<string, unknown> = {}): Promise<Chat> =>
        platform().core.request<Chat>("/api/chats", { method: "POST", body }),
    updateChat: (containerId: string, patch: Record<string, unknown>): Promise<Chat> =>
        platform().core.request<Chat>(`/api/chats/${encodeURIComponent(containerId)}`, {
            method: "PATCH",
            body: patch
        }),
    setActiveChatNode: (containerId: string, body: Record<string, unknown>): Promise<void> =>
        platform().core.request<void>(`/api/chats/${encodeURIComponent(containerId)}/active`, {
            method: "POST",
            body
        }),
    forkChat: (containerId: string, body: Record<string, unknown>): Promise<Chat> =>
        platform().core.request<Chat>(`/api/chats/${encodeURIComponent(containerId)}/fork`, {
            method: "POST",
            body
        }),
    listChats: (): Promise<ChatSummary[]> => platform().core.request<ChatSummary[]>("/api/chats"),
    agentModels: (): Promise<AgentModelsResponse> => platform().core.request<AgentModelsResponse>("/api/agent/models")
};

/** Logs a failure and tells the person, with the error's own description. */
export function report(message: string, error: unknown): void {
    logger.warn(message, error);
    platform().ui.toast(message, { kind: "error", description: describeError(error) });
}
