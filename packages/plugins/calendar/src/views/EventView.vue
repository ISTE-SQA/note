<script setup lang="ts">
import { Checkbox } from "@note/ui/checkbox";
import { ScrollArea } from "@note/ui/scroll-area";
import { Field, FieldLabel } from "@note/ui/field";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Button } from "@note/ui/button";
import { DateField } from "@note/ui/date-time";
import { TimeField } from "@note/ui/date-time";
import Invitees from "../components/Invitees.vue";
import RepeatField from "../components/RepeatField.vue";
import {
    invitedAlready,
    replyFor,
    sendInvitation,
    sendOutcome,
    sendPending,
    staleInvitees,
    tellInvitees
} from "../lib/invitations";
import { weekStartsOn as weekStartFor } from "@note/ui/date-time";
import { insideEventCard, OPEN_FROM_CARD } from "../lib/interaction";
import { refile } from "../lib/periods";
import { isOverride, movedFrom } from "../lib/series";
import {
    endsAt,
    eventConfig,
    formatDay,
    formatTime,
    formatWhen,
    fromDayAndTime,
    inviteeKey,
    isCancelled,
    readEvent,
    startsAt,
    type EventFields,
    type Invitee,
    type Partstat
} from "../lib/model";
import { appendProse, createProse, type ContainerContext } from "@note/plugin-api";
import { ProseField } from "@note/editor-document/prose";
import { computed, onMounted, ref, watch } from "vue";

/**
 * One event, as a tab (§7.9). Six fields and nothing else — the whole point of an entry is that it
 * is small, and a form with a section per field would make a two-line appointment look like a
 * project.
 *
 * **Editing writes as you type, debounced.** There is no save button because there is nowhere for a
 * draft to live: the fields are `container.config`, the platform's rule for such things is
 * last-write-wins, and a form that holds unsaved state is a form that loses it when a pane is split.
 * What that costs is honest to say: two people editing one event at the same moment do not merge,
 * the later write wins, and neither is told. That is the platform's rule for configuration, not a
 * gap this plugin invented (CLAUDE.md §4.3).
 */
const props = defineProps<{ ctx: ContainerContext }>();

const canEdit = computed(() => props.ctx.permission.value !== "view");
const locale = props.ctx.platform.locale;
const weekStartsOn = weekStartFor(locale);
/** Read once: an editor open across midnight marking the wrong day is not worth a timer. */
const today = new Date();

const title = ref(props.ctx.container.value.title);
const fields = ref<EventFields>(readEvent(props.ctx.container.value.config));

/** The two halves of a date-time, which is what `<input type="date">` and `time` deal in. */
const startDay = ref("");
const startTime = ref("");
const endDay = ref("");
const endTime = ref("");

function spread(value: EventFields): void {
    const begins = startsAt(value);
    const ends = value.allDay ? new Date(endsAt(value).getTime() - 86_400_000) : endsAt(value);
    startDay.value = formatDay(begins);
    startTime.value = formatTime(begins);
    endDay.value = formatDay(ends);
    endTime.value = formatTime(ends);
}

spread(fields.value);

/**
 * A change from elsewhere — a rename in the tree, the mirror, another browser — replaces what is on
 * screen unless this instance is the one that made it. `writing` is that guard: without it, every
 * debounced write bounced back through `container` and reset the caret to the end of the field being
 * typed in.
 */
let writing = false;
/** Typed here and not yet written: newer than anything that can arrive, and about to be saved. */
let pending = false;
watch(
    () => props.ctx.container.value,
    (container) => {
        if (writing || pending) {
            return;
        }
        title.value = container.title;
        fields.value = readEvent(container.config);
        spread(fields.value);
    },
    { deep: true }
);

// --- writing -------------------------------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | undefined;

function schedule(): void {
    if (!canEdit.value) {
        return;
    }
    clearTimeout(timer);
    pending = true;
    timer = setTimeout(() => void write(), 400);
}

async function write(): Promise<void> {
    writing = true;
    pending = false;
    try {
        await props.ctx.containers.update(props.ctx.containerId, {
            title: title.value.trim() || "Untitled event",
            config: eventConfig(fields.value)
        });
        // Changing the date changes where the entry belongs. Filing is done here, after the write,
        // rather than as part of it: the value is saved either way, and a move that fails must not
        // look like an edit that was lost.
        await refile(props.ctx.containers, props.ctx.container.value, fields.value, locale);
    } catch (error) {
        props.ctx.ui.toast("Could not save the event", { kind: "error", description: String(error) });
    } finally {
        // One tick after the write, so the `containerChanged` frame it causes is the one ignored.
        setTimeout(() => (writing = false), 50);
    }
}

props.ctx.onDispose(() => {
    clearTimeout(timer);
    if (canEdit.value) {
        void write();
    }
});

// --- the notes, which are a page (ADR 0021) -------------------------------------------------------

/**
 * Carrying the old inline notes into the document.
 *
 * Two callers write `config.notes` and neither of them has an editor: the invitation reader, which
 * files a mail's description with the event it made, and the agent, whose `edit` schema still names
 * the field. Plus every event written before the notes were a page. So on opening, anything left in
 * there is moved — appended to the document if there is one, seeded into a new one if there is not —
 * and the field is cleared, which is what makes this run once per event rather than on every open.
 *
 * A failure leaves both halves as they were, so the next opening tries again. What must not happen is
 * the clear landing without the write, and that is why the order is what it is.
 */
async function carryOldNotes(): Promise<void> {
    const stale = fields.value.notes.trim();
    if (!stale || !canEdit.value) {
        return;
    }
    try {
        let notesId = fields.value.notesId;
        if (notesId) {
            await appendProse(props.ctx, notesId, stale);
        } else {
            notesId = (
                await createProse(props.ctx, {
                    containerId: props.ctx.containerId,
                    title: "Notes",
                    seed: stale
                })
            ).id;
        }
        fields.value.notes = "";
        fields.value.notesId = notesId;
        await write();
    } catch (error) {
        props.ctx.log.warn("could not move this event's notes into a document", { error: String(error) });
    }
}

onMounted(() => void carryOldNotes());

/** Whether this view is the inside of the calendar's event card (see `insideEventCard`). */
const titleRow = ref<HTMLElement>();
const inCard = ref(false);
onMounted(() => {
    inCard.value = insideEventCard(titleRow.value);
});

function openFromCard(event: MouseEvent): void {
    (event.currentTarget as HTMLElement).dispatchEvent(
        new CustomEvent(OPEN_FROM_CARD, { bubbles: true, composed: true })
    );
}

/** The page was made, or emptied and taken away: either way the event records where it is. */
function rememberNotes(id: string | null): void {
    fields.value.notesId = id;
    void write();
}

/** Re-reads the four inputs into the stored shape. All-day events keep dates and drop the clock. */
function gather(): void {
    if (fields.value.allDay) {
        fields.value.start = startDay.value;
        fields.value.end = endDay.value < startDay.value ? startDay.value : endDay.value;
    } else {
        const begins = fromDayAndTime(startDay.value, startTime.value || "09:00");
        let ends = fromDayAndTime(endDay.value || startDay.value, endTime.value || startTime.value || "10:00");
        if (ends.getTime() <= begins.getTime()) {
            ends = new Date(begins.getTime() + 60 * 60 * 1000);
            endDay.value = formatDay(ends);
            endTime.value = formatTime(ends);
        }
        fields.value.start = begins.toISOString();
        fields.value.end = ends.toISOString();
    }
    touch();
}

/**
 * A change the people already invited would need to be told about, stamped and then saved.
 *
 * Bound to the when, the where, the title and the repeat rule — and deliberately not to the notes,
 * the guest list or an answer coming back, which all write the event without moving the appointment.
 * The stamp is what raises the "these people have the old time" bar (ADR 0029); putting it on every
 * write would raise that bar over adding a guest, which is not a change anybody needs telling about.
 *
 * It does not send anything. The editor saves on a debounce, so a send from here would be a send from
 * a timer — half a typed title mailed to everybody — and the capability that delivers is `humanOnly`
 * besides (§8, D14). What this does is make the offer *appear*; the button underneath it is a person.
 */
function touch(): void {
    if (!canEdit.value) {
        return;
    }
    fields.value.changedAt = new Date().toISOString();
    schedule();
}

/**
 * The priority buttons. Saved **without** stamping `changedAt`: how much a meeting matters to me is
 * not something its guests hold an old copy of, so choosing one must not raise "send an update".
 */
const priorityOptions: { value: EventFields["priority"]; label: string }[] = [
    { value: "", label: "None" },
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" }
];

function setPriority(value: EventFields["priority"]): void {
    if (!canEdit.value || fields.value.priority === value) {
        return;
    }
    fields.value.priority = value;
    schedule();
}

function toggleAllDay(value: boolean): void {
    fields.value.allDay = value;
    gather();
}

// --- the guest list (§7.9) -------------------------------------------------------------------------

const sending = ref(false);

function addInvitee(invitee: Invitee): void {
    if (fields.value.invitees.some((existing) => inviteeKey(existing) === inviteeKey(invitee))) {
        return;
    }
    fields.value.invitees = [...fields.value.invitees, invitee];
    void write();
}

function removeInvitee(invitee: Invitee): void {
    fields.value.invitees = fields.value.invitees.filter((existing) => inviteeKey(existing) !== inviteeKey(invitee));
    void write();
}

/**
 * Sends to everybody who has not been invited yet.
 *
 * The loop, the per-person write and the wording all live in `sendPending` now, because the
 * quick-create popup's Save does the same thing (ADR 0029's "send on a click", with the click being
 * the one that files the event). What stays here is what is local: this screen's `fields` ref and its
 * debounced writer.
 *
 * This is still a button and only a button. The agent may write the guest list — it is `config`, and
 * `calendar.createEvent` takes it — and it cannot press this (§8, D14).
 */
async function sendInvitations(): Promise<void> {
    if (sending.value || !canEdit.value) {
        return;
    }
    sending.value = true;
    try {
        const outcome = await sendPending({
            ctx: props.ctx,
            title: title.value.trim() || "Untitled event",
            fields: fields.value,
            persist: async (next) => {
                fields.value = next;
                await write();
            }
        });
        const said = sendOutcome(outcome.sent, outcome.failed);
        props.ctx.ui.toast(said.message, {
            kind: said.kind,
            ...(outcome.failed > 0
                ? {
                      description:
                          outcome.sent > 0 ? `${outcome.sent} of them did. The rows say which.` : "The rows say why."
                  }
                : {})
        });
    } finally {
        sending.value = false;
    }
}

// --- answering somebody else's invitation, and calling off one of ours (ADR 0029) -----------------

/**
 * Whether this event is somebody else's meeting.
 *
 * An event has an organizer only when it was made from an invitation, and then the question this
 * screen has to answer is not "who is coming" but "are you". The two are the same appointment seen
 * from opposite ends, and an event never has both.
 */
const invited = computed(() => Boolean(fields.value.organizer));
const organizerName = computed(() => fields.value.organizer?.name || fields.value.organizer?.address || "");
const cancelled = computed(() => isCancelled(fields.value));
const answering = ref(false);

/**
 * The people holding an invitation that no longer matches the appointment (ADR 0029).
 *
 * Only ever a question about a meeting of *ours*: an event somebody else called is theirs to move,
 * and a cancelled one is not going to be updated, it is over.
 */
const stale = computed(() => (invited.value || cancelled.value ? [] : staleInvitees(fields.value)));
const alreadyInvited = computed(() => invitedAlready(fields.value));

/**
 * Tells everybody who already has an invitation that it has changed — Outlook's "send update", and
 * the same message: the same `UID` at a higher `SEQUENCE`, so their client moves the meeting it holds
 * instead of drawing a second one beside it.
 *
 * Offered rather than done. The change is already saved by the time this appears — the appointment is
 * a fact about this calendar the moment it is edited, whether or not anybody has been told yet — so
 * declining leaves a correct event and a bar that goes on saying who has the old time.
 */
async function sendUpdate(): Promise<void> {
    if (sending.value || !canEdit.value) {
        return;
    }
    sending.value = true;
    try {
        const outcome = await tellInvitees({
            ctx: props.ctx,
            title: title.value.trim() || "Untitled event",
            fields: fields.value,
            method: "REQUEST",
            persist: async (next) => {
                fields.value = next;
                await write();
            }
        });
        if (outcome.failed === 0) {
            props.ctx.ui.toast(`${outcome.sent} ${outcome.sent === 1 ? "person has" : "people have"} the new time`, {
                kind: "success"
            });
        } else {
            props.ctx.ui.toast(`${outcome.failed} could not be told`, {
                kind: "error",
                description:
                    outcome.sent > 0 ? `${outcome.sent} of them were. The rows say which.` : "The rows say why."
            });
        }
    } finally {
        sending.value = false;
    }
}

/**
 * Answers, and tells the organizer.
 *
 * Written down first and sent second, deliberately: the answer is a fact about this calendar the
 * moment it is given, and an organizer's mail server being down must not mean the event stays
 * unanswered here. A send that fails says so and leaves the answer standing.
 */
async function respond(partstat: Partstat): Promise<void> {
    if (answering.value || !canEdit.value) {
        return;
    }
    answering.value = true;
    try {
        fields.value.myPartstat = partstat;
        await write();

        const organizer = fields.value.organizer;
        if (!organizer?.address) {
            // An invitation with no organizer to answer — a bare `.ics` somebody attached. Recording
            // it is the whole of what can be done, and it is worth doing.
            return;
        }
        const reply = replyFor({
            ctx: props.ctx,
            title: title.value.trim() || "Untitled event",
            fields: fields.value,
            partstat,
            now: new Date()
        });
        await sendInvitation(
            props.ctx,
            { channel: "mail", address: organizer.address, name: organizer.name, providerId: "" },
            reply
        );
        props.ctx.ui.toast(`${organizerName.value || "The organizer"} has been told`, { kind: "success" });
    } catch (error) {
        props.ctx.ui.toast("Your answer is saved here, but could not be sent", {
            kind: "error",
            description: String(error)
        });
    } finally {
        answering.value = false;
    }
}

/**
 * Calls off a meeting of ours: `METHOD:CANCEL` to everybody who was actually invited, and the event
 * marked cancelled here.
 *
 * Only to the people an invitation went to. Somebody added to the list and never invited has nothing
 * to be told about, and mailing them a cancellation for a meeting they never heard of is the sort of
 * thing that makes people distrust a calendar.
 *
 * The event is **kept**, not deleted. A cancelled meeting is a thing that was in your week, and the
 * record of it being called off is what makes the empty afternoon legible.
 *
 * **Any event can be marked cancelled**, not only one with guests (2026-09-21): a dentist appointment
 * that fell through, or somebody else's meeting called off by word of mouth, is as worth keeping as a
 * struck-through entry as any. With nobody to tell it is just the mark — no question asked, because
 * the banner's "Not cancelled" takes it back — and no `SEQUENCE` bump, which is a number only the
 * organizer's messages may move.
 */
async function cancelEvent(): Promise<void> {
    if (sending.value || !canEdit.value) {
        return;
    }
    const recipients = alreadyInvited.value;
    if (invited.value || recipients.length === 0) {
        fields.value.status = "CANCELLED";
        schedule();
        return;
    }
    const confirmed = await props.ctx.ui.confirm("Cancel this event?", {
        description:
            recipients.length > 0
                ? `${recipients.length} ${recipients.length === 1 ? "person" : "people"} will be told it is off. ` +
                  "The event stays here, marked cancelled."
                : "Nobody was invited, so nothing is sent. The event stays here, marked cancelled.",
        confirmLabel: "Cancel the event"
    });
    if (!confirmed) {
        return;
    }

    sending.value = true;
    try {
        const outcome = await tellInvitees({
            ctx: props.ctx,
            title: title.value.trim() || "Untitled event",
            fields: fields.value,
            method: "CANCEL",
            persist: async (next) => {
                fields.value = next;
                await write();
            }
        });
        props.ctx.ui.toast(
            outcome.failed === 0
                ? "Cancelled, and everybody has been told"
                : `Cancelled — ${outcome.failed} could not be told`,
            { kind: outcome.failed === 0 ? "success" : "warning" }
        );
    } finally {
        sending.value = false;
    }
}

/**
 * Takes the mark back. When guests were told it was off, the change is stamped like any other, so the
 * "this has changed since it was sent" bar offers to tell them it is on again — an update at a higher
 * `SEQUENCE`, which every client reads as the meeting reinstated. Nobody is mailed from here.
 */
function uncancelEvent(): void {
    if (!canEdit.value || !cancelled.value) {
        return;
    }
    fields.value.status = "";
    if (!invited.value && alreadyInvited.value.length > 0) {
        touch();
    } else {
        schedule();
    }
}

const summary = computed(() => formatWhen(fields.value, locale));

/** Whether this event is one changed occurrence of a series rather than an appointment of its own. */
const override = computed(() => isOverride(fields.value));

/**
 * What the banner says, which is **the scope of an edit** first and the history second.
 *
 * The first version of this said "one occurrence of a repeating event, changed" on an exception that
 * had just been made and was still identical to the occurrence it replaced — true of the container
 * and false of everything on the screen under it. What a person opening this needs to know is that
 * typing here moves one Thursday and not all of them; where it used to be is worth a clause only once
 * it has actually moved.
 */
const occurrenceNote = computed(() => {
    const moved = movedFrom(fields.value, locale);
    return moved
        ? `One occurrence of a repeating event, moved from ${moved}. Changes here are about this one.`
        : "One occurrence of a repeating event. Changes here are about this one, not the series.";
});
/** The series it belongs to: its parent, which is where an exception is filed and only there. */
const seriesId = computed(() => (override.value ? props.ctx.container.value.parentId : null));

function openSeries(): void {
    if (seriesId.value) {
        props.ctx.ui.open(seriesId.value, { exact: true });
    }
}
</script>

<template>
    <!--
        `scroll-area-bounded` beside `scroll-area-fill`, for the one place this view is not a pane:
        the card the calendar opens over the grid (`EventCard`). That box has no definite height, so
        reka's viewport — `height: 100%` — resolves to `auto` and takes the whole form's height, and
        the card's `overflow-hidden` then clips everything below the fold with no scrollbar to notice.
        The card sets `--scroll-area-bound`, which is a custom property and therefore inherits across
        the shadow boundary into this view; in a tab nothing sets it and the rule computes to no
        maximum at all. See `.scroll-area-bounded` in `@note/ui/base.css`.
    -->
    <ScrollArea class="scroll-area-fill scroll-area-bounded h-full">
        <div class="flex flex-1 flex-col gap-3 bg-background p-4 text-foreground">
            <!-- In the card, the way out to a tab sits at the end of the title and scrolls with it
             (`insideEventCard`); in a tab there is nowhere further to go, so there is no button. The
             glyph is mail's, chat's and the library's own "open in a tab". -->
            <div ref="titleRow" class="flex items-center gap-1">
                <input
                    v-model="title"
                    class="min-w-0 flex-1 border-0 border-b border-b-transparent bg-transparent py-0.5 font-[inherit] text-[1.25rem] font-semibold text-foreground focus:border-b-border focus:outline-none"
                    type="text"
                    :readonly="!canEdit"
                    aria-label="Title"
                    placeholder="Untitled event"
                    @input="touch"
                />
                <Button
                    v-if="inCard"
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    class="size-7 flex-none text-muted-foreground"
                    aria-label="Open this event in a tab"
                    data-tip="Open in a tab"
                    data-testid="event-card-open"
                    @click="openFromCard"
                >
                    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                        <path
                            d="M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </Button>
            </div>

            <p class="m-0 text-[0.8125rem] text-muted-foreground">{{ summary }}</p>

            <!-- One occurrence of a series, changed (ADR 0029). Said here because everything below is
             about this occurrence alone and nothing about it says so: the fields look exactly like an
             ordinary appointment's, and somebody editing the time of a standup has a right to know
             whether they are moving one of them or all of them. -->
            <p
                v-if="override"
                class="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-muted px-2.5 py-1.5 text-[0.8125rem] text-muted-foreground"
                data-testid="event-occurrence-note"
            >
                <span class="flex-1">{{ occurrenceNote }}</span>
                <Button v-if="seriesId" size="sm" variant="outline" @click="openSeries">Open the series</Button>
            </p>

            <!-- The event was called off. Said once, at the top, because everything below it is now a
             description of something that is not happening. -->
            <div
                v-if="cancelled"
                class="m-0 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md bg-destructive/10 px-2.5 py-1.5 text-[0.8125rem] text-destructive"
                data-testid="event-cancelled-bar"
            >
                <span class="flex-1">This event has been cancelled.</span>
                <Button
                    v-if="canEdit"
                    variant="outline"
                    size="sm"
                    type="button"
                    data-testid="event-uncancel"
                    @click="uncancelEvent"
                >
                    Not cancelled
                </Button>
            </div>

            <!-- The appointment moved after it was sent out, and the people holding it do not know
             (ADR 0029). Above the fields rather than beside the guest list, because it is a fact about
             the meeting and not about any one row: what is on screen below is no longer what those
             people have. The button is the whole point of the bar — it is offered, not done, because
             the editor saves on a timer and a send must be a person. -->
            <div
                v-if="stale.length > 0"
                class="m-0 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md bg-primary/10 px-2.5 py-1.5 text-[0.8125rem]"
                data-testid="event-update-bar"
            >
                <span class="flex-1">
                    This has changed since it was sent.
                    {{ stale.length === 1 ? "One person has" : `${stale.length} people have` }} the old version.
                </span>
                <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    :disabled="!canEdit || sending"
                    data-testid="event-send-update"
                    @click="sendUpdate"
                >
                    Send update
                </Button>
            </div>

            <!-- Somebody else's meeting: the question is whether you are coming (ADR 0029). -->
            <div v-if="invited && !cancelled" class="flex flex-wrap items-center gap-2">
                <span class="text-[0.8125rem] text-muted-foreground select-none">
                    <template v-if="organizerName">Invited by {{ organizerName }}.</template>
                    <template v-else>You were invited.</template>
                </span>
                <Button
                    v-for="answer in [
                        { value: 'ACCEPTED', label: 'Yes' },
                        { value: 'TENTATIVE', label: 'Maybe' },
                        { value: 'DECLINED', label: 'No' }
                    ]"
                    :key="answer.value"
                    type="button"
                    size="sm"
                    :variant="fields.myPartstat === answer.value ? 'default' : 'outline'"
                    :disabled="!canEdit || answering"
                    @click="respond(answer.value as Partstat)"
                >
                    {{ answer.label }}
                </Button>
            </div>

            <div class="flex max-w-[32rem] flex-col gap-2.5">
                <Label class="flex items-center gap-1.5 text-[0.8125rem] font-normal">
                    <Checkbox
                        :model-value="fields.allDay"
                        :disabled="!canEdit"
                        @update:model-value="toggleAllDay(!fields.allDay)"
                    />
                    All day
                </Label>

                <div class="flex items-end gap-2">
                    <Field class="flex flex-col gap-1 text-[0.75rem]">
                        <FieldLabel>Starts</FieldLabel>
                        <DateField
                            v-model="startDay"
                            :today="today"
                            :week-starts-on="weekStartsOn"
                            :locale="locale"
                            :disabled="!canEdit"
                            label="Start day"
                            @update:model-value="gather"
                        />
                    </Field>
                    <TimeField
                        v-if="!fields.allDay"
                        v-model="startTime"
                        :locale="locale"
                        :disabled="!canEdit"
                        label="Start time"
                        @update:model-value="gather"
                    />
                </div>

                <div class="flex items-end gap-2">
                    <Field class="flex flex-col gap-1 text-[0.75rem]">
                        <FieldLabel>Ends</FieldLabel>
                        <DateField
                            v-model="endDay"
                            :today="today"
                            :week-starts-on="weekStartsOn"
                            :locale="locale"
                            :disabled="!canEdit"
                            label="End day"
                            @update:model-value="gather"
                        />
                    </Field>
                    <TimeField
                        v-if="!fields.allDay"
                        v-model="endTime"
                        :locale="locale"
                        :disabled="!canEdit"
                        label="End time"
                        @update:model-value="gather"
                    />
                </div>

                <!-- How often, which is a property of the event rather than of any one occurrence:
                 editing this edits the series (ADR 0029). Absent on an exception, which *is* one
                 occurrence (ADR 0029): a rule written here would make a series inside a series, and
                 every occurrence it produced would be an appointment nothing else in the product can
                 explain. -->
                <Field v-if="!override" class="flex flex-col gap-1 text-[0.75rem]">
                    <FieldLabel>Repeats</FieldLabel>
                    <RepeatField
                        v-model="fields.recurrence"
                        :start="startsAt(fields)"
                        :locale="locale"
                        :all-day="fields.allDay"
                        :week-starts-on="weekStartsOn"
                        :today="today"
                        :disabled="!canEdit"
                        @update:model-value="touch"
                    />
                </Field>

                <Field class="flex flex-col gap-1 text-[0.75rem]">
                    <FieldLabel html-for="event-where">Where</FieldLabel>
                    <Input
                        id="event-where"
                        v-model="fields.location"
                        type="text"
                        :readonly="!canEdit"
                        placeholder="A room, a link, nothing"
                        @input="touch"
                    />
                </Field>

                <Field class="flex flex-col gap-1 text-[0.75rem]">
                    <FieldLabel>Priority</FieldLabel>
                    <div class="flex flex-wrap gap-1" role="group" aria-label="Priority" data-testid="event-priority">
                        <Button
                            v-for="option in priorityOptions"
                            :key="option.value || 'none'"
                            type="button"
                            size="sm"
                            :variant="fields.priority === option.value ? 'secondary' : 'outline'"
                            :aria-pressed="fields.priority === option.value"
                            :disabled="!canEdit"
                            @click="setPriority(option.value)"
                        >
                            {{ option.label }}
                        </Button>
                    </div>
                </Field>

                <!-- Who is coming, and how each of them will be told (§7.9). Below the where and above
                 the notes, which is the order the questions are asked in: what, when, where, who. -->
                <Field class="flex flex-col gap-1 text-[0.75rem]">
                    <FieldLabel>People</FieldLabel>
                    <Invitees
                        :ctx="ctx"
                        :invitees="fields.invitees"
                        :editable="canEdit"
                        :sending="sending"
                        @add="addInvitee"
                        @remove="removeInvitee"
                        @send="sendInvitations"
                    />
                </Field>

                <!-- The one field of an appointment that is prose, and therefore a page of its own
                 (ADR 0021): an agenda, a list of what to bring, the paper being discussed embedded
                 where it is being discussed. It appears in the tree once there is something on it. -->
                <Field class="flex flex-col gap-1 text-[0.75rem]">
                    <FieldLabel>Notes</FieldLabel>
                    <ProseField
                        :ctx="ctx"
                        title="Notes"
                        :known-id="fields.notesId ?? undefined"
                        :editable="canEdit"
                        add-label="Add notes"
                        @created="rememberNotes"
                        @removed="rememberNotes(null)"
                    />
                </Field>
            </div>

            <!-- Calling it off. For a meeting of ours with guests who were told, that tells them; for
             anything else it is only the mark, and the banner above takes it back. -->
            <p v-if="!cancelled" class="m-0">
                <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    :disabled="!canEdit || sending"
                    data-testid="event-cancel"
                    @click="cancelEvent"
                >
                    {{ !invited && alreadyInvited.length > 0 ? "Cancel and tell guests" : "Mark as cancelled" }}
                </Button>
            </p>

            <p
                v-if="fields.source"
                class="m-0 flex select-none items-center gap-1.5 text-[0.8125rem] text-muted-foreground"
            >
                From
                <Button variant="outline" size="sm" type="button" @click="ctx.ui.open(fields.source!)">
                    the message it came from
                </Button>
            </p>
        </div>
    </ScrollArea>
</template>
