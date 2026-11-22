import { manifestOf } from "../../plugins/manifest.js";
import type { PluginRegistry } from "../../plugins/registry.js";
import { platformSkills } from "./platform.js";

/**
 * What the agent can look up how to do (ADR 0057).
 *
 * A **skill** is one page of procedural knowledge — the order to do something in, the choice that is
 * easy to get wrong, one worked example — written by whoever owns the thing it is about. The platform
 * declares its own in `platform.ts`; a plugin declares its own in its manifest, beside the
 * capabilities and triggers the page is about.
 *
 * It reaches the model in two levels, and the split is the whole design. The **index** — one line per
 * skill — is in the system message, because a skill nobody knows exists is never read, and because
 * the same argument `rootsBlock` makes applies: a line is cheaper than the round it saves. The
 * **body** is behind `read_skill`, because it is a page, and a page per plugin in every system
 * message is the problem this replaces rather than a fix for it.
 *
 * Assembled per turn, out of the plugins that are **enabled**, for the reason the operation registry
 * is: installing a plugin adds skills and disabling one should take them away, and a list built at
 * boot teaches things this instance can no longer do.
 */
export interface Skill {
    /** Namespaced by whoever declared it: `note.core/build-a-workflow`, `dev.note.mail/write-a-reply`. */
    id: string;
    name: string;
    /** One line, saying when to use it. This is what the index costs. */
    description: string;
    body: string;
    /** What to call the author when the body is handed over — "Note", "Mail". */
    source: string;
    when: { containerTypes: string[]; operations: string[] };
}

/** The platform's own, in the position a plugin's id occupies. Matches `triggers.ts`. */
const platformSource = "note.core";

/**
 * The most the index will list.
 *
 * The index is the only part of this that every conversation pays for, so it is the part with a
 * bound. Forty lines is about 600 tokens; past that the block is doing to the system message exactly
 * what it was built to stop, and the honest answer is that some plugin has written a manual.
 */
export const maxIndexed = 40;

/** The platform's skills, then every enabled plugin's, skipping a manifest that no longer parses. */
export async function allSkills(plugins: PluginRegistry): Promise<Skill[]> {
    const skills: Skill[] = platformSkills.map((skill) => named(platformSource, "Note", skill));
    for (const row of await plugins.enabledRows()) {
        let manifest;
        try {
            manifest = manifestOf(row);
        } catch {
            // A manifest that no longer parses is a plugin that is already broken elsewhere. Losing
            // its skills is not the failure worth reporting here, and a turn is worth more than a log
            // line: the rest of the index still assembles.
            continue;
        }
        for (const skill of manifest.skills) {
            skills.push(named(manifest.id, manifest.name, skill));
        }
    }
    return skills;
}

/** Both callers' shapes at once: a manifest's parsed skill, and the platform's as it is written. */
type Declared = Omit<Skill, "id" | "source" | "when"> & {
    id: string;
    when?: { containerTypes?: string[]; operations?: string[] } | undefined;
};

function named(source: string, sourceName: string, skill: Declared): Skill {
    return {
        id: `${source}/${skill.id}`,
        name: skill.name,
        description: skill.description,
        body: skill.body,
        source: sourceName,
        when: {
            containerTypes: skill.when?.containerTypes ?? [],
            operations: skill.when?.operations ?? []
        }
    };
}

/**
 * The skill a caller meant.
 *
 * Exact first, then the **unnamespaced** name if exactly one skill has it. The namespace is there so
 * that two plugins can both write a page called `write-a-reply`, and it is not there to make a model
 * that typed `build-a-workflow` spend a round being told it should have typed `note.core/` in front.
 * Ambiguous stays ambiguous: two matches is no match, and the error names both.
 */
export function findSkill(skills: readonly Skill[], wanted: string): Skill | undefined {
    const asked = wanted.trim();
    const exact = skills.find((skill) => skill.id === asked);
    if (exact) {
        return exact;
    }
    const bare = skills.filter((skill) => skill.id.slice(skill.id.indexOf("/") + 1) === asked);
    return bare.length === 1 ? bare[0] : undefined;
}

/** The nearest few ids, for an error that teaches rather than merely refusing — as `authoring.ts` does. */
export function nearestSkills(skills: readonly Skill[], wanted: string): Skill[] {
    const needle = wanted.toLowerCase().trim().replace(/^.*\//, "");
    if (!needle) {
        return skills.slice(0, 4);
    }
    const words = needle.split(/[^a-z0-9]+/).filter(Boolean);
    return skills
        .filter((skill) => {
            const haystack = `${skill.id} ${skill.name} ${skill.description}`.toLowerCase();
            return words.some((word) => word.length > 2 && haystack.includes(word));
        })
        .slice(0, 4);
}
