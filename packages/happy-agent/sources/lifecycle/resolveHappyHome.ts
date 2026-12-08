import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Happy's private root: `HAPPY_HOME_DIR` when set, relative to the home directory, else `~/.happy`. */
export function resolveHappyHome(
    environment: NodeJS.ProcessEnv = process.env,
    homeDirectory: string = homedir(),
): string {
    const configured = environment.HAPPY_HOME_DIR?.trim();
    if (configured === undefined || configured.length === 0) {
        return join(homeDirectory, ".happy");
    }
    const expanded = configured.startsWith("~")
        ? join(homeDirectory, configured.slice(1))
        : configured;
    return isAbsolute(expanded) ? expanded : join(homeDirectory, expanded);
}
