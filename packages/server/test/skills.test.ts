import { describe, expect, it } from "vitest";
import { pluginSkillSchema } from "@note/protocol";
import { skillsBlock } from "../src/agent/prompt.js";
import { allSkills, findSkill, maxIndexed, nearestSkills, type Skill } from "../src/agent/skills/index.js";
import { platformSkills } from "../src/agent/skills/platform.js";
import type { PluginRegistry } from "../src/plugins/registry.js";

/**
 * The skills mechanism, without a database (ADR 0057).
 *
 * What is actually being guarded here is the **index**, because it is the part every conversation
 * pays for and the part that fails silently. A skill missing from it is a feature the assistant has
 * quietly forgotten it has; a skill listed twice is two ways to ask for the same page. Neither shows
 * up as an error anywhere.
 *
 * The bodies are checked for shape, not for prose. Whether the workflow skill's worked example is a
 * graph that builds is a question only the catalogue can answer, and it is asked in
 * `workflows.integration.test.ts` where there is one.
 */

/** No plugins installed: the platform's own are what is left, which is the interesting floor. */
const noPlugins = { enabledRows: async () => [] } as unknown as PluginRegistry;

const skill = (id: string, when: Skill["when"] = { containerTypes: [], operations: [] }): Skill => ({
    id,
    name: id,
    description: `what ${id} is for`,
    body: "…",
    source: "Test",
    when
});

describe("the platform's own skills", () => {
    it("are valid declarations, by the same schema a plugin's go through", () => {
        for (const declared of platformSkills) {
            const parsed = pluginSkillSchema.safeParse(declared);
            expect(parsed.success, `${declared.id}: ${parsed.error?.message ?? ""}`).toBe(true);
        }
    });

    it("are namespaced under note.core, as the platform's triggers are", async () => {
        const skills = await allSkills(noPlugins);
        expect(skills.length).toBe(platformSkills.length);
        for (const one of skills) {
            expect(one.id.startsWith("note.core/")).toBe(true);
            expect(one.source).toBe("Note");
        }
    });

    it("have ids nobody has used twice", async () => {
        const ids = (await allSkills(noPlugins)).map((one) => one.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    /**
     * The two paragraphs this replaced were in `instructions`, so the whole point of moving them is
     * that they are now paid for only when read. A body that leaked back into the block would undo
     * that without failing anything else.
     */
    it("cost the index a line each and nothing more", async () => {
        const skills = await allSkills(noPlugins);
        const block = skillsBlock(skills);
        for (const one of skills) {
            expect(block).toContain(one.id);
            expect(block).toContain(one.description);
            expect(block).not.toContain(one.body);
        }
        expect(block.split("\n").length).toBe(skills.length + 1);
    });
});

describe("the index", () => {
    it("is empty when there is nothing to list, rather than saying so", () => {
        expect(skillsBlock([])).toBe("");
    });

    it("marks what is about the container the user is looking at, and puts it first", () => {
        const block = skillsBlock(
            [skill("a/one"), skill("a/two", { containerTypes: ["workflow"], operations: [] })],
            ["workflow"]
        );
        const lines = block.split("\n").slice(1);
        expect(lines[0]).toContain("a/two");
        expect(lines[0]).toContain("about what you are looking at");
        expect(lines[1]).toContain("a/one");
        expect(lines[1]).not.toContain("about what you are looking at");
    });

    /**
     * A cap that silently dropped skills would be the worst version of this: the assistant would not
     * know the page existed, and nothing anywhere would say a page had been hidden. If the line ever
     * appears in a real deployment it is telling us to build `list_skills`.
     */
    it("says out loud when it could not list everything", () => {
        const many = Array.from({ length: maxIndexed + 3 }, (_, at) => skill(`a/skill-${at}`));
        const block = skillsBlock(many);
        expect(block).toContain("3 more are installed and not listed.");
        expect(block).toContain("a/skill-0");
        expect(block).not.toContain(`a/skill-${maxIndexed + 2}`);
    });
});

describe("asking for one by name", () => {
    const skills = [skill("note.core/build-a-workflow"), skill("dev.note.mail/write-a-reply")];

    it("takes the whole id", () => {
        expect(findSkill(skills, "note.core/build-a-workflow")?.id).toBe("note.core/build-a-workflow");
    });

    /** The namespace is there so two plugins can both call a page `write-a-reply`. It is not there to
     * make a model that typed the name spend a round being told to type a prefix. */
    it("takes the name alone when only one skill has it", () => {
        expect(findSkill(skills, "write-a-reply")?.id).toBe("dev.note.mail/write-a-reply");
    });

    it("refuses a name two plugins both use, rather than picking one", () => {
        const both = [...skills, skill("dev.note.rocketchat/write-a-reply")];
        expect(findSkill(both, "write-a-reply")).toBeUndefined();
    });

    it("suggests something rather than only refusing", () => {
        expect(nearestSkills(skills, "workflow").map((one) => one.id)).toContain("note.core/build-a-workflow");
    });
});
