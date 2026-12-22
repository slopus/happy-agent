import { once } from "node:events";
import { createServer } from "node:net";

/** For protocols that require a concrete port in configuration before a child starts.
 * Whenever the fixture owns the listener directly, bind port zero on that listener instead. */
export async function loopbackTestPort(): Promise<number> {
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    try {
        const address = probe.address();
        if (address === null || typeof address === "string")
            throw new Error("Missing loopback test port.");
        return address.port;
    } finally {
        await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
}
