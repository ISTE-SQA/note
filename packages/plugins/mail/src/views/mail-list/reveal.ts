import { traceOpen } from "@note/plugin-api";
import { nextTick, watch, type ComputedRef, type Ref } from "vue";
import { queueMessage, showInThread, type MailTarget } from "../../lib/navigators";
import type { Row } from "./rows";

/**
 * Showing a row somebody asked for from outside the list (ADR 0028, ADR 0059): a search hit or a
 * notification resolved to this folder — selected, unhidden by the filter, found in whichever page
 * holds it, and scrolled to.
 *
 * A module of its own because finding a row in a paged folder is a small protocol with its own
 * ordering rules — list again from the top first, then page down, and give way to a newer reveal —
 * and none of it is drawing the list. It works on `MailList.vue`'s own state, handed in as a
 * {@link RevealScope}.
 */

/** What a reveal reads and writes of the list (`MailList.vue`), and the two facts it keeps itself. */
export interface RevealScope {
    /** The row asked for, written from outside; one-shot — cleared by whoever acts on it. */
    revealed: Ref<string | undefined>;
    selected: Ref<string | undefined>;
    selectedRow: Ref<string | undefined>;
    selectedSubject: Ref<string>;
    filter: Ref<string>;
    shown: ComputedRef<Row[]>;
    filling: Ref<boolean>;
    loading: Ref<boolean>;
    folderId: ComputedRef<string>;
    /** Where the list's next page starts, or nothing at the end of the folder — read when it is needed. */
    after(): string | undefined;
    load(options?: { quiet?: boolean }): Promise<void>;
    loadMore(): Promise<void>;
    scrollToIndex(at: number): void;
    /** The mail inside {@link revealed} that was asked for, when the asker knew — see {@link showRevealed}. */
    message: string | undefined;
    /**
     * Which reveal is the current one. **A newer one ends an older one**, quietly (2026-10-19): a reveal
     * that has not found its row keeps paging after the reader has shown the mail — the open it was
     * traced under already over — and one still going when the next notification was opened paged on
     * under *that* open's trace and ended it as "row not found". It also restarted nothing: the new
     * reveal's listing left the old one's pages coming back to nobody, so it counted forty pages it had
     * never read.
     */
    turn: number;
}

/** Until a page being taken has landed — or ten seconds, since a listing can end without saying so. */
function pageInFlight(filling: Ref<boolean>): Promise<void> {
    if (!filling.value) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const done = (): void => {
            clearTimeout(timer);
            stop();
            resolve();
        };
        const timer = setTimeout(done, 10_000);
        const stop = watch(filling, (now) => {
            if (!now) {
                done();
            }
        });
    });
}

/**
 * Where among the shown rows a revealed mail is: the row of `message` itself when there is one,
 * otherwise the first row for conversation `id`; -1 when neither is shown.
 */
function shownIndexOf(scope: RevealScope, id: string, message: string | undefined): number {
    const exact = message ? scope.shown.value.findIndex((candidate) => candidate.container.id === message) : -1;
    return exact >= 0
        ? exact
        : scope.shown.value.findIndex((candidate) => candidate.container.id === id || candidate.reference === id);
}

/**
 * Pages down the folder, at most forty pages, until `find` answers with a row, and traces how far it
 * read. Returns that row's index, -1 when the folder ended or stalled without it, or `undefined` once
 * `superseded` says a newer reveal has taken over.
 */
async function pageDownTo(
    scope: RevealScope,
    find: () => number,
    superseded: () => boolean
): Promise<number | undefined> {
    let at = -1;
    let pages = 0;
    let stalled = false;
    for (let guard = 0; at < 0 && scope.after() && guard < 40; guard += 1) {
        // A page the window is already taking is the next page: waited for, not asked for twice.
        await pageInFlight(scope.filling);
        if (superseded()) {
            return undefined;
        }
        at = find();
        if (at >= 0 || !scope.after()) {
            break;
        }
        const cursor = scope.after();
        await scope.loadMore();
        if (superseded()) {
            return undefined;
        }
        if (scope.after() === cursor) {
            // Nothing was read: a page already in flight, a listing started underneath, a failure.
            // Counting it as a page searched is how forty pages went by in a quarter of a second.
            stalled = true;
            break;
        }
        pages += 1;
        at = find();
    }
    if (pages > 0 || stalled) {
        traceOpen("mail: paged down", { pages, rows: scope.shown.value.length, ...(stalled && { stalled }) });
    }
    return at;
}

/**
 * The row {@link revealed} names: selected, unhidden and scrolled to.
 *
 * Selected even when it is not a row of this folder — the reader draws any container it is given, and
 * `follow` (MailList.vue) hoists a mail into the conversation holding it when there is one. Only the scrolling
 * needs a row, because only a row is a thing on screen to scroll to.
 */
export async function showRevealed(scope: RevealScope): Promise<void> {
    const id = scope.revealed.value;
    if (!id) {
        return;
    }
    const turn = ++scope.turn;
    const superseded = (): boolean => turn !== scope.turn;
    scope.revealed.value = undefined;
    scope.selected.value = id;
    scope.selectedRow.value = undefined;
    // A filter typed earlier can be hiding the very row that was asked for, and a list that answers
    // "no thread matches" to a mail somebody has just clicked on is the search saying it found
    // nothing where it has in fact found something. Clearing it lists the folder again, so this
    // waits for that listing rather than for a re-render.
    if (scope.filter.value.trim()) {
        scope.filter.value = "";
        await scope.load();
        if (superseded()) {
            return;
        }
    }
    // A hit is as likely to be the oldest mail in the folder as the newest, and the folder is paged:
    // the row may be in a page nobody has asked for yet.
    // A conversation is listed by its mail (`FILED_VERSION`): the row for the very mail that was
    // asked for when this folder has one, and otherwise any row whose conversation it is — the newest
    // of them, which is the first one down.
    const message = scope.message;
    scope.message = undefined;
    const find = (): number => shownIndexOf(scope, id, message);
    let at = find();
    traceOpen("mail: list searched", at >= 0 ? "found" : { missing: id, message, rows: scope.shown.value.length });
    if (at < 0) {
        /**
         * **Listed again from the top before paging down**, because the row is most often *newer*
         * than the list, not older: a notification is about a mail that has just arrived, and a
         * folder already on screen has rows from before it — the change that would have redrawn it is
         * still on its way, or was missed while the phone slept. Paging only ever reads further
         * *down*, past the end of what is drawn, so it could not find that row at all: it read up
         * to forty pages of two hundred, one after the other, and then gave up (2026-10-13).
         */
        await scope.load({ quiet: true });
        if (superseded()) {
            return;
        }
        at = find();
        traceOpen("mail: list read again", at >= 0 ? "found" : { missing: true, rows: scope.shown.value.length });
    }
    if (at < 0) {
        const paged = await pageDownTo(scope, find, superseded);
        if (paged === undefined) {
            return;
        }
        at = paged;
    }
    if (at < 0) {
        traceOpen("mail: row not found", { ended: !scope.after() }, "failed");
        return;
    }
    scope.selectedSubject.value = scope.shown.value[at]!.subject;
    scope.selectedRow.value = scope.shown.value[at]!.id;
    await nextTick();
    scope.scrollToIndex(at);
    traceOpen("mail: row selected");
}

/**
 * A folder opened as a tab of its own, answering for what is found in it (ADR 0059).
 *
 * Registered only when this list **is** the container's view. Inside the account it shares that
 * view's context, and a second registrar on one context is two answers to the same question — so the
 * account's own navigator would be the one overwritten, and a hit under the account would be shown by
 * whichever folder happened to be on screen.
 */
export async function revealHere(scope: RevealScope, target: MailTarget): Promise<boolean> {
    if (target.folderId !== scope.folderId.value) {
        // Another folder entirely: this view cannot show it, and the shell opens the mail in a tab.
        return false;
    }
    if (!target.rowId) {
        // The folder itself was the hit, and it is what this view already is.
        return true;
    }
    scope.revealed.value = target.rowId;
    scope.message = target.messageId;
    if (!scope.loading.value) {
        await showRevealed(scope);
    }
    if (target.messageId && !showInThread(target.rowId, target.messageId)) {
        queueMessage(target.rowId, target.messageId);
    }
    return true;
}
