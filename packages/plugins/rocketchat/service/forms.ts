import type { Container, PluginRpcEnvelope, UpdateContainerRequest } from "@note/protocol";
import type { CreateContainerInput, Logger } from "@note/plugin-sdk-server";
import type { UiAnswer } from "../src/lib/uikit.js";
import type { SurfaceEvent } from "./surfaces.js";
import type { CommandRequest, ViewActionRequest, ViewSubmitRequest } from "./rocketchat/apps.js";
import { draftForPress, formAction, runCommand, submitForm } from "./forms/gestures.js";
import { checkForm, commands, draftForm, formSteps } from "./forms/agent.js";

/**
 * Slash commands and the forms apps open for them, as the service runs them (ADR 0231).
 *
 * Three gestures, each a person's press and none of them the agent's — they are RPC actions the
 * manifest does not declare, so the platform asks for `edit` on the room and no tool reaches them:
 *
 * - **`runCommand`** runs the command on the first line of a draft. An app's command usually answers
 *   by opening a form, and **a form is the whole of a draft, never a part of one**: when the command
 *   was all the draft said, the form takes its place (`form`, and the browser empties the text); when
 *   more was written after it, the form goes into a draft of its own and the rest stays where it was,
 *   a message. Either way the form's draft stays — half-filled, reopened later, or filled in by the
 *   agent's `answers` — until it is submitted or thrown away. A command that opens nothing has done
 *   what it does, and its draft goes — unless the server answered with something to read ("User not
 *   found"), when it stays to be corrected, or more was written after it, which stays as a message.
 * - **`formAction`** presses something inside the form ("Add a choice"), checked against the stored
 *   view as a press in a message is checked against its stored blocks. The stored view is only one
 *   this service sealed when the app sent it (`forms/sealed-form.ts`): a draft's `config` is anybody's
 *   with `edit` on the room, and the press goes to the app the view names, as the owner.
 * - **`submitForm`** submits it. The values come from the window that showed them, and only fields the
 *   stored view has are sent (`viewState`): what is submitted is what somebody was shown.
 *
 * A refusal is an answer (`{ refused }`), never a throw: the platform turns every thrown service error
 * into "the service refused that action", and the app's own words are what the person needs.
 */

/** The parts of a RocketChat account this needs. `RocketChatSource` is one. */
export interface FormSource {
    runCommand(request: CommandRequest): Promise<void>;
    viewAction(request: ViewActionRequest): Promise<UiAnswer>;
    submitView(request: ViewSubmitRequest): Promise<UiAnswer>;
    listenForSurfaces(): Promise<SurfaceWatch>;
    close(): Promise<void>;
}

export interface SurfaceWatch {
    wait(triggerId: string, ms: number): Promise<SurfaceEvent | undefined>;
    notices(roomId: string): string[];
    close(): void;
}

interface FormClient {
    getContainer(id: string): Promise<Container>;
    /** `undefined` for a container that is gone (404); every other failure throws. */
    findContainer(id: string): Promise<Container | undefined>;
    getContainerText(id: string): Promise<{ text: string }>;
    writeContent(id: string, text: string, mode?: "replace" | "append"): Promise<number>;
    updateContainer(id: string, patch: UpdateContainerRequest): Promise<Container>;
    createContainer(request: CreateContainerInput): Promise<Container>;
    deleteContainer(id: string): Promise<void>;
}

export interface FormDeps {
    client: FormClient;
    logger: Logger;
    /**
     * The key a stored form is sealed with (`forms/sealed-form.ts`): this service's own token, which
     * nothing that writes drafts holds. A press and a submit act only on a form sealed with it.
     */
    key: string;
    /** The server container above a room or a draft. */
    serverOf(containerId: string): Promise<Container>;
    connect(server: Container): Promise<FormSource>;
    /** Reads the room back at once, so what the app posted appears where it was asked for. */
    echo(serverId: string, room: Container): Promise<void>;
    /** How long to wait for an app's form after the REST call, and for a built-in's notice. */
    waits?: { app: number; builtIn: number; afterPress: number };
}

/** What every answer to the browser is made of. */
export type FormAnswer =
    /** `draftId`: the draft that holds the form — the one that ran it, or a new one beside it (`rest`). */
    | { form: true; draftId?: string; rest?: true; said?: string[] }
    /** `rest`: the draft stays, holding what was written after the command. */
    | { ran: true; kept?: boolean; rest?: true; said?: string[]; surface?: string }
    | { done: true; said?: string[] }
    | { closed: true }
    | { refused: string; fields?: Record<string, string> };

/** What every gesture below shares: the service's dependencies and the waits it settled on. */
export interface FormContext {
    deps: FormDeps;
    waits: { app: number; builtIn: number; afterPress: number };
}

/**
 * The RPC handlers for the three gestures and the agent's form operations (see the comment at the
 * top of this file). Each handler is a module-level function below, given the shared `FormContext`.
 */
export function formHandlers(deps: FormDeps) {
    const ctx: FormContext = { deps, waits: deps.waits ?? { app: 3_000, builtIn: 800, afterPress: 1_200 } };

    return {
        /** Runs the command the draft's text starts with (ADR 0231). */
        runCommand(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            return runCommand(ctx, envelope);
        },

        /** Presses a button, or picks from a menu, inside the draft's form. */
        formAction(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            return formAction(ctx, envelope);
        },

        /** Submits the draft's form with what the window showed. */
        submitForm(envelope: PluginRpcEnvelope): Promise<FormAnswer> {
            return submitForm(ctx, envelope);
        },

        /**
         * A form an app opened in answer to a press in a **message** (ADR 0230's `view`), put into a
         * new draft in the room so it is drawn, kept and submitted like any other. Answers with the
         * draft, or nothing when the view is not a modal this can hold.
         */
        draftForPress(room: Container, threadId: string, answer: UiAnswer): Promise<{ draftId: string } | undefined> {
            return draftForPress(ctx, room, threadId, answer);
        },

        /**
         * The commands this server has, for the agent: what each is, and — for one whose form somebody
         * has opened before — the fields it asks, named the way a draft's `answers` names them.
         */
        commands(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return commands(ctx, envelope);
        },

        /** The agent's answers for a form, checked and cleaned; nothing is written (`rocketchat.checkForm`). */
        checkForm(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return checkForm(ctx, envelope);
        },

        /**
         * A draft that is a form, from the agent (`rocketchat.draftForm`): checked as `checkForm` checks
         * it, then written as `command` and `answers` and no text, so the box draws it as the form's card.
         * With `draftId`, replaces what an earlier one of this room's drafts said instead.
         */
        draftForm(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return draftForm(ctx, envelope);
        },

        /**
         * The agent's steps in a form draft (`rocketchat.formSteps`, ADR 0231): opens its form on the
         * server if it is not open yet — running the command, as the person's Open does — and presses
         * the controls it names, in order: buttons and menus, never the submit, which is not a control
         * of the form's and stays the person's. Every step reaches the app on the RocketChat server, so
         * the capability always asks, once, with the steps in the question. Stops at the first step that
         * does not work, and answers with what was done and what the form holds now.
         */
        formSteps(envelope: PluginRpcEnvelope): Promise<Record<string, unknown>> {
            return formSteps(ctx, envelope);
        }
    };
}
