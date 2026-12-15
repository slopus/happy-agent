import { testTeamJwt } from "../../../../scripts/testTeamJwt.js";
import { HappyAgentClient } from "@slopus/happy-agent-client";
import { createAgentGym, type AgentGymOptions } from "@slopus/happy-agent-gym";

/** Enables real local JWT authentication on a test-owned installation, without external services. */
export async function surfaceTeamClients(options: AgentGymOptions = {}) {
    const { config, tokenFor } = testTeamJwt();
    const gym = await createAgentGym({
        ...options,
        config: `${options.config ?? ""}\n${config}`,
        teamUser: { token: tokenFor("alice"), name: "Alice" },
    });
    const clientFor = (subject: string) => {
        return new HappyAgentClient({
            endpoint: "http://happy-agent.gym",
            fetch: (input, init) => {
                const original = new Request(input, init);
                const endpoint = gym.daemon.httpUrl;
                if (endpoint === undefined)
                    throw new Error("The team fixture has no HTTP endpoint.");
                const url = new URL(original.url);
                return fetch(new Request(new URL(url.pathname + url.search, endpoint), original));
            },
            token: tokenFor(subject),
        });
    };
    const alice = clientFor("alice");
    const bob = clientFor("bob");
    const onboard = async (client: HappyAgentClient, name: string) => {
        const initial = (await client.getProfile()).profile;
        return (await client.updateProfile({ name }, { ifMatch: initial.version })).profile.userId!;
    };
    try {
        return {
            gym,
            alice,
            bob,
            aliceId: (await alice.getProfile()).profile.userId!,
            bobId: await onboard(bob, "Bob"),
            clientFor,
            onboard,
            tokenFor,
        };
    } catch (error) {
        await gym.dispose();
        throw error;
    }
}
