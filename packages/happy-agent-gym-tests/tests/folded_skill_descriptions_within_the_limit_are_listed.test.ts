import { createAgentGym } from "@slopus/happy-agent-gym";
import { expect, it } from "vitest";

/**
 * A folded description in three paragraphs that YAML reads as exactly `length` characters: each
 * blank line is one line break, and the clipped scalar ends in one more.
 */
const foldedSkill = (name: string, length: number) => {
    const opening = "Use for home automation.\n\nTriggers:\n- editing automations\n\n";
    const read = "Use for home automation.\nTriggers: - editing automations\n";
    const padding = "x".repeat(length - read.length - 1);
    const block = `${opening}${padding}`.replaceAll(/^(?=.)/gmu, "  ");
    return `---\nname: ${name}\ndescription: >\n${block}\n---\nInstructions for ${name}.`;
};
const plainSkill = (name: string, length: number) =>
    `---\nname: ${name}\ndescription: ${"x".repeat(length)}\n---\nInstructions for ${name}.`;

it("lists folded skill descriptions up to the limit as YAML reads them", async () => {
    const skills = {
        "folded-0991": foldedSkill("folded-0991", 991),
        "folded-1023": foldedSkill("folded-1023", 1_023),
        "folded-1024": foldedSkill("folded-1024", 1_024),
        "folded-1025": foldedSkill("folded-1025", 1_025),
        "plain-1024": plainSkill("plain-1024", 1_024),
        "plain-1025": plainSkill("plain-1025", 1_025),
        undescribed: "---\nname: undescribed\n---\nNo description.",
    };
    const listed = ["folded-0991", "folded-1023", "folded-1024", "plain-1024"];
    const gym = await createAgentGym({
        files: Object.fromEntries(
            Object.entries(skills).map(([name, document]) => [
                `.agents/skills/${name}/SKILL.md`,
                document,
            ]),
        ),
        inference: [
            { content: [{ type: "tool_call", name: "list_skills", arguments: {} }] },
            {
                content: [
                    { type: "tool_call", name: "read_skill", arguments: { name: "folded-1023" } },
                ],
            },
            { content: [{ type: "text", text: "Read it." }] },
        ],
    });
    try {
        await gym.send("List the skills and read folded-1023.");
        const results = JSON.stringify(gym.inference.toolResults());
        expect(Object.keys(skills).filter((name) => results.includes(`${name}/SKILL.md`))).toEqual(
            listed,
        );
        expect(results).toContain("Instructions for folded-1023.");
        const agent = await gym.client.getAgent(gym.defaultSessionId);
        const commands = agent.slashCommands.map((command) => command.name);
        expect(Object.keys(skills).filter((name) => commands.includes(name))).toEqual(listed);
        expect(gym.errors).toEqual([]);
        expect(gym.inference.unscripted).toEqual([]);
    } finally {
        await gym.dispose();
    }
}, 60_000);
