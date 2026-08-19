import { z } from "zod";

/**
 * How much a single operation is trusted to do without being asked about (ADR 0035).
 *
 * An **operation** is one thing the product can do to a container: a platform tool the agent holds,
 * a capability a plugin publishes (§2.5), or an action on a container's context menu. All three are
 * described the same way so that the agent, the shell's menus and — eventually — a workflow node
 * (ADR 0037) read one classification rather than three.
 *
 * The class answers a question about **intent**, never about authority. Whoever runs an operation
 * still goes through `requirePermission` exactly as a REST call does; approving something the ACL
 * refuses still fails. This only decides whether a person is asked first.
 */
export const riskClasses = ["read", "write", "confirm", "never"] as const;

export const riskSchema = z.enum(riskClasses);

/** See {@link riskClasses}. */
export type Risk = z.infer<typeof riskSchema>;

/**
 * What each class means to a caller that is deciding whether to run something.
 *
 * `read` runs in every mode. `write` runs in `auto` and asks in `ask`. `confirm` asks in **both** —
 * it is the class for anything that cannot be taken back easily, restructures somebody else's tree,
 * or leans on a system outside this one — and it can neither be auto-approved nor waved through for
 * the rest of a conversation. `never` is not offered at all: no tool, no dialog, no argument.
 */
export const riskOrder: Record<Risk, number> = { read: 0, write: 1, confirm: 2, never: 3 };

/** Whether `a` is at least as cautious as `b`. Risk may be escalated for one call and never lowered. */
export function atLeastAsCautious(a: Risk, b: Risk): boolean {
    return riskOrder[a] >= riskOrder[b];
}

/** The stricter of two classes. Used where a call escalates its own declaration (ADR 0035). */
export function escalate(declared: Risk, to: Risk): Risk {
    return riskOrder[to] > riskOrder[declared] ? to : declared;
}

/**
 * Verbs that put something into the world outside this instance.
 *
 * Matched against the **last dotted segment** of an operation's name, so `contacts.sendInvitation`
 * and `mail.send` are both caught while `containers.resend`… is not, which is deliberate: this is a
 * prefix test on a verb, not a substring search, and a name that merely contains "send" somewhere in
 * the middle is far more likely to be a noun than a push.
 *
 * It exists because the classification is only as good as the manifest, and the failure it guards is
 * asymmetric: a plugin that publishes `chat.sendMessage` and declares no class should end up closed,
 * not merely noisy. A manifest that means something else says so explicitly and wins.
 */
const sendShaped = ["send", "post", "invite", "react", "publish", "reply", "share"];

/**
 * Whether a name's verb is one of {@link sendShaped}.
 *
 * Two narrowings, and both earn their keep. The test runs on the **last dotted segment**, because
 * that is where an operation's verb is and matching anywhere in the string would catch nouns. And the
 * prefix has to end at a **camelCase boundary** — the segment either *is* the word or continues with
 * a capital — because capability names are camelCase by the schema's own regex, and without it
 * `search.reactivate` is a push and `mail.reactionCount` is a push. `sendInvitation`, `postMessage`
 * and `replyAll` still are, which is the whole population this is guarding against.
 *
 * It stays a guess. A manifest that says otherwise wins, in both directions.
 */
export function looksLikePush(name: string): boolean {
    const verb = name.split(".").pop() ?? name;
    return sendShaped.some((prefix) => {
        if (!verb.startsWith(prefix)) {
            return false;
        }
        const rest = verb.slice(prefix.length);
        return rest === "" || rest[0] === rest[0]!.toUpperCase();
    });
}

/**
 * The class of an operation whose manifest may or may not have said.
 *
 * **`read` and `write` are never derived.** An earlier draft of ADR 0035 derived `read` from
 * `permission: "view"`, which is the one thing that record's own options section rejects — and the
 * first-party manifests prove it within a page: `rocketchat.refresh`, `rocketchat.stopFetching` and
 * `mediawiki.refresh` all ask for `view` and all three *do something*, one of them to somebody else's
 * server. A permission says who may ask, not what happens.
 *
 * So the derivation only ever produces the two cautious answers, and an operation nobody classified
 * is `confirm`: it still runs, and it stops to ask first, in either mode. That is wrong in the
 * harmless direction — an author who forgets gets a dialog nobody wanted rather than a `send` the
 * model reached silently — and it puts the cost of forgetting on the author rather than on the user.
 *
 * A `confirm` *string* on a container action needs no branch here: it already means "ask before this
 * runs", which is what the fallback says anyway. It stays the sentence the dialog shows.
 */
export function resolveRisk(declaration: { name?: string; risk?: Risk; humanOnly?: boolean }): Risk {
    if (declaration.risk) {
        // An explicit declaration wins in both directions, including *down* from the send-shaped
        // guess: only the plugin knows whether its `post` reaches anybody.
        return declaration.risk;
    }
    if (declaration.humanOnly) {
        return "never";
    }
    if (declaration.name && looksLikePush(declaration.name)) {
        return "never";
    }
    return "confirm";
}
