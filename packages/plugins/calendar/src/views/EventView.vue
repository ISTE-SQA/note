<script setup lang="ts">
import { Checkbox } from "@note/ui/checkbox";
import { ScrollArea } from "@note/ui/scroll-area";
import { Field, FieldLabel } from "@note/ui/field";
import { Input } from "@note/ui/input";
import { Label } from "@note/ui/label";
import { Button } from "@note/ui/button";
import DateField from "../components/DateField.vue";
import TimeField from "../components/TimeField.vue";
import Invitees from "../components/Invitees.vue";
import RepeatField from "../components/RepeatField.vue";
import {
    invitationFor,
    invitedAlready,
    replyFor,
    sendInvitation,
    staleInvitees,
    tellInvitees
} from "../lib/invitations";
import { weekStartsOn as weekStartFor } from "../lib/locale";
import { refile } from "../lib/periods";
import {
    endsAt,
    eventConfig,
    formatDay,
    formatTime,
    formatWhen,
    fromDayAndTime,
    inviteeKey,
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
watch(
    () => props.ctx.container.value,
    (container) => {
        if (writing) {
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
    timer = setTimeout(() => void write(), 400);
}

async function write(): Promise<void> {
    writing = true;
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

// --- the notes, which are a page (ADR 0024) -------------------------------------------------------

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
 * The stamp is what raises the "these people have the old time" bar (ADR 0080); putting it on every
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
 * Sends to everybody who has not been invited yet, one at a time, and writes down what happened to
 * each of them.
 *
 * **Sequential, and recorded as it goes.** Two people on two different channels are two different
 * servers, and one of them being down is not a reason for the other's invitation to be lost or sent
 * twice: each result lands on its own row before the next is attempted, so pressing the button again
 * after a failure retries exactly the ones that failed.
 *
 * This is also the only path that sends anything. The agent may write this list — it is `config`, and
 * `calendar.createEvent` takes it — and it cannot press this button (§8, D14).
 */
async function sendInvitations(): Promise<void> {
    if (sending.value || !canEdit.value) {
        return;
    }
    sending.value = true;
    const invitation = invitationFor({
        ctx: props.ctx,
        title: title.value.trim() || "Untitled event",
        fields: fields.value,
        invitees: fields.value.invitees,
        now: new Date()
    });
    let sent = 0;
    let failed = 0;
    try {
        for (const invitee of [...fields.value.invitees]) {
            if (invitee.sentAt) {
                continue;
            }
            try {
                const answer = await sendInvitation(props.ctx, invitee, invitation);
                // Which plugin took it is worth writing down even when it was already known: for a
                // typed address it is the only moment this is ever learned.
                patchInvitee(invitee, {
                    sentAt: answer.sentAt,
                    providerId: answer.providerId,
                    ...(answer.containerId ? { messageId: answer.containerId } : {})
                });
                sent++;
            } catch (error) {
                patchInvitee(invitee, { error: error instanceof Error ? error.message : String(error) });
                failed++;
            }
            await write();
        }
    } finally {
        sending.value = false;
    }
    if (failed === 0) {
        props.ctx.ui.toast(`${sent} invitation${sent === 1 ? "" : "s"} sent`, { kind: "success" });
    } else {
        props.ctx.ui.toast(`${failed} invitation${failed === 1 ? "" : "s"} did not go`, {
            kind: "error",
            description: sent > 0 ? `${sent} of them did. The rows say which.` : "The rows say why."
        });
    }
}

/**
 * Writes the outcome onto one row. `error` is *removed* rather than set to `undefined`, because a
 * spread does not delete a key and a failure left behind under a row that now says "invited" is a
 * row that contradicts itself.
 */
function patchInvitee(
    invitee: Invitee,
    patch: { sentAt?: string; error?: string; providerId?: string; messageId?: string }
): void {
    fields.value.invitees = fields.value.invitees.map((existing) => {
        if (inviteeKey(existing) !== inviteeKey(invitee)) {
            return existing;
        }
        const next: Invitee = { ...existing };
        if (patch.sentAt) {
            next.sentAt = patch.sentAt;
        }
        if (patch.providerId) {
            next.providerId = patch.providerId;
        }
        if (patch.messageId) {
            next.messageId = patch.messageId;
        }
        if (patch.error) {
            next.error = patch.error;
        } else {
            delete next.error;
        }
        return next;
    });
}

// --- answering somebody else's invitation, and calling off one of ours (ADR 0071) -----------------

/**
 * Whether this event is somebody else's meeting.
 *
 * An event has an organizer only when it was made from an invitation, and then the question this
 * screen has to answer is not "who is coming" but "are you". The two are the same appointment seen
 * from opposite ends, and an event never has both.
 */
const invited = computed(() => Boolean(fields.value.organizer));
const organizerName = computed(() => fields.value.organizer?.name || fields.value.organizer?.address || "");
const cancelled = computed(() => fields.value.status === "CANCELLED");
const answering = ref(false);

/**
 * The people holding an invitation that no longer matches the appointment (ADR 0080).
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
 */
async function cancelEvent(): Promise<void> {
    if (sending.value || !canEdit.value) {
        return;
    }
    const recipients = alreadyInvited.value;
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

const summary = computed(() => formatWhen(fields.value, locale));
</script>

<template>
    <ScrollArea class="scroll-area-fill h-full">
        <div class="flex flex-1 flex-col gap-3 bg-background p-4 text-foreground">
            <input
                v-model="title"
                class="border-0 border-b border-b-transparent bg-transparent py-0.5 font-[inherit] text-[1.25rem] font-semibold text-foreground focus:border-b-border focus:outline-none"
                type="text"
                :readonly="!canEdit"
                aria-label="Title"
                placeholder="Untitled event"
                @input="touch"
            />

            <p class="m-0 text-[0.8125rem] text-muted-foreground">{{ summary }}</p>

            <!-- The event was called off. Said once, at the top, because everything below it is now a
             description of something that is not happening. -->
            <p
                v-if="cancelled"
                class="m-0 rounded-md bg-destructive/10 px-2.5 py-1.5 text-[0.8125rem] text-destructive"
            >
                This event has been cancelled.
            </p>

            <!-- The appointment moved after it was sent out, and the people holding it do not know
             (ADR 0080). Above the fields rather than beside the guest list, because it is a fact about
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

            <!-- Somebody else's meeting: the question is whether you are coming (ADR 0071). -->
            <div v-if="invited && !cancelled" class="flex flex-wrap items-center gap-2">
                <span class="text-[0.8125rem] text-muted-foreground">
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
                 editing this edits the series (ADR 0071). -->
                <Field class="flex flex-col gap-1 text-[0.75rem]">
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
                 (ADR 0024): an agenda, a list of what to bring, the paper being discussed embedded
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

            <!-- Ours to call off, which is the other end of the same conversation. Only offered when
             there is somebody to tell, because an event with no guests is deleted, not cancelled. -->
            <p v-if="!invited && !cancelled && fields.invitees.length > 0" class="m-0">
                <Button variant="outline" size="sm" type="button" :disabled="!canEdit || sending" @click="cancelEvent">
                    Cancel this event
                </Button>
            </p>

            <p v-if="fields.source" class="m-0 flex items-center gap-1.5 text-[0.8125rem] text-muted-foreground">
                From
                <Button variant="outline" size="sm" type="button" @click="ctx.ui.open(fields.source!)">
                    the message it came from
                </Button>
            </p>
        </div>
    </ScrollArea>
</template>
