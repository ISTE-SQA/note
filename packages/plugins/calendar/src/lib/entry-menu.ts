import type { Ref } from "vue";
import type { MenuItem } from "../components/CalendarMenu.vue";
import type { CalendarEntry } from "./events.js";
import type { MenuRequest } from "./interaction.js";
import { invitedAlready } from "./invitations.js";
import { isCancelled, readEvent } from "./model.js";
import { isOverride } from "./series.js";

/**
 * The items of the calendar's context menu — what is offered for a chip and for an empty slot.
 *
 * A table of its own because it is the one place the menu's wording and its rules live, and it is
 * decided by the entry alone: what is done when an item is picked is `entry-actions.ts`.
 */

/**
 * What may be done to what was right-clicked.
 *
 * Reading is always offered and editing is offered greyed out rather than hidden: a menu whose
 * length depends on your permission is one where the item you are looking for has silently moved.
 *
 * `canEdit` is read only where an item depends on it, as the view's computed did.
 */
export function entryMenuItems(request: MenuRequest | null, canEdit: Readonly<Ref<boolean>>): MenuItem[] {
    if (!request) {
        return [];
    }
    if (request.target.kind === "event") {
        return eventItems(request.target.entry, canEdit);
    }
    return [
        { id: "new", label: "New event", disabled: !canEdit.value },
        { id: "new-all-day", label: "New all-day event", disabled: !canEdit.value },
        { id: "open-day", label: "Open this day" }
    ];
}

/** The items for a chip: a changed occurrence, an occurrence of a series, or a plain event. */
function eventItems(entry: CalendarEntry, canEdit: Readonly<Ref<boolean>>): MenuItem[] {
    /*
     * A chip that **is** a changed occurrence (ADR 0029): a container of its own, filed under the
     * series. Its items are about the pair — this one, and the series it came out of — because
     * every one of them is otherwise ambiguous. "Delete" in particular: deleting the container
     * alone puts the occurrence back at the rule's time, which is a restore and not a delete, so
     * the two are separate items that say which they are.
     */
    if (isOverride(entry.fields)) {
        return [
            { id: "open", label: "Open" },
            { id: "open-series", label: "Open the series" },
            { id: "restore", label: "Put it back in the series", disabled: !canEdit.value },
            { id: "skip-override", label: "Skip this one", danger: true, disabled: !canEdit.value }
        ];
    }

    // A chip for one occurrence of a repeating event is a chip for a *series* (ADR 0029), and
    // three of these items would otherwise quietly mean something else: "delete" would take the
    // whole series, "move to today" would move all of it, and "duplicate" would make a second
    // series. So the series says so, and gains the things only an occurrence can be asked: to
    // happen differently, to be the start of a change from here on, or not to happen.
    if (entry.occurrence) {
        return [
            { id: "open", label: "Open the series" },
            { id: "change-one", label: "Change just this one", disabled: !canEdit.value },
            {
                id: "change-following",
                label: "Change this and all following",
                // A split writes a second series with a `UID` of its own, which is a new meeting.
                // Doing that to a meeting somebody else called would be a fork of *their* series
                // that their next update overwrites — so it is offered only for ours.
                disabled: !canEdit.value || Boolean(readEvent(entry.container.config).organizer)
            },
            { id: "skip", label: "Skip this one", disabled: !canEdit.value },
            { id: "duplicate", label: "Copy this one out", disabled: !canEdit.value },
            { id: "delete", label: "Delete the series", danger: true, disabled: !canEdit.value }
        ];
    }
    // An event people were actually invited to is **cancelled**, not deleted (ADR 0029). The item
    // says so rather than deleting quietly and leaving everybody holding a meeting that no longer
    // exists — which is what this menu did, and it is the one place a calendar can lie to other
    // people's calendars. Deleting is still what happens to an event nobody was told about.
    // Any other event can be marked cancelled too, and kept struck through (2026-09-21).
    const told = invitedAlready(entry.fields).length > 0 && !entry.fields.organizer;
    const cancelling: MenuItem = isCancelled(entry.fields)
        ? { id: "uncancel", label: "Not cancelled", disabled: !canEdit.value }
        : told
          ? { id: "cancel", label: "Cancel and tell guests", danger: true, disabled: !canEdit.value }
          : { id: "cancel", label: "Mark as cancelled", disabled: !canEdit.value };
    return [
        { id: "open", label: "Open" },
        { id: "duplicate", label: "Duplicate", disabled: !canEdit.value },
        { id: "today", label: "Move to today", disabled: !canEdit.value },
        cancelling,
        ...(told ? [] : [{ id: "delete", label: "Delete", danger: true, disabled: !canEdit.value }])
    ];
}
