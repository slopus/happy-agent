import { Server } from "node:http";
import { writeFile, stat } from "node:fs/promises";
import { expect, vi } from "vitest";
import type { WorkspaceProxy } from "../../sources/api/WorkspaceProxy.js";

/** Change only the private listener's bind call. The owner-only admission, header timeout,
 * mode, duplicate listener check and shutdown all still run in the real proxy. */
export async function listenPrivateProxy(proxy: WorkspaceProxy, path: string) {
    await writeFile(path, "", { flag: "wx", mode: 0o600 });
    const listen = Server.prototype.listen;
    let port: number | undefined;
    const bind = vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function (
        this: Server,
        ...args: unknown[]
    ) {
        expect(args[0]).toBe(path);
        const server = listen.call(this, { host: "127.0.0.1", port: 0 });
        server.once("listening", () => {
            const address = server.address();
            if (address !== null && typeof address !== "string") port = address.port;
        });
        return server;
    });
    try {
        await proxy.listen(path);
    } finally {
        bind.mockRestore();
    }
    if (port === undefined) throw new Error("The private proxy did not bind on loopback.");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    await proxy.listen(path);
    await expect(proxy.listen(`${path}-other`)).rejects.toThrow("already listening");
    return { host: "127.0.0.1", port };
}
