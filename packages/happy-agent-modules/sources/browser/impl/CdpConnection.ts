import type { Readable, Writable } from "node:stream";

/** How long one protocol command may take before it is treated as lost. */
const COMMAND_TIMEOUT_MS = 30_000;

export interface CdpEvent {
    readonly method: string;
    readonly params: Record<string, unknown>;
    /** The attached target the event came from; absent for browser-level events. */
    readonly sessionId?: string;
}

export class CdpError extends Error {
    constructor(method: string, message: string) {
        super(`${method}: ${message}`);
        this.name = "CdpError";
    }
}

/**
 * The DevTools protocol over Chrome's `--remote-debugging-pipe`.
 *
 * Chrome reads commands from its file descriptor 3 and writes replies and events to 4, each one a
 * JSON object followed by a NUL byte. There is no port, so no other local process can reach the
 * browser or its cookies. Flattened sessions travel on the same pipe, named by `sessionId`.
 */
export class CdpConnection {
    readonly #writable: Writable;
    readonly #pending = new Map<
        number,
        {
            readonly method: string;
            readonly resolve: (value: Record<string, unknown>) => void;
            readonly reject: (error: Error) => void;
            readonly timer: ReturnType<typeof setTimeout>;
        }
    >();
    readonly #listeners = new Set<(event: CdpEvent) => void>();
    readonly #closeListeners = new Set<() => void>();
    #nextId = 1;
    #buffer = "";
    #closed = false;

    constructor(writable: Writable, readable: Readable) {
        this.#writable = writable;
        readable.setEncoding("utf8");
        readable.on("data", (chunk: string) => this.#receive(chunk));
        readable.on("close", () => this.#close());
        readable.on("error", () => this.#close());
        writable.on("error", () => this.#close());
    }

    get closed(): boolean {
        return this.#closed;
    }

    async send<Result = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
    ): Promise<Result> {
        if (this.#closed) throw new CdpError(method, "The browser connection is closed.");
        const id = this.#nextId++;
        const message = JSON.stringify({
            id,
            method,
            params,
            ...(sessionId === undefined ? {} : { sessionId }),
        });
        return await new Promise<Result>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new CdpError(method, "The browser did not answer in time."));
            }, COMMAND_TIMEOUT_MS);
            timer.unref();
            this.#pending.set(id, {
                method,
                resolve: resolve as (value: Record<string, unknown>) => void,
                reject,
                timer,
            });
            this.#writable.write(`${message}\0`);
        });
    }

    onEvent(listener: (event: CdpEvent) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    onClose(listener: () => void): () => void {
        if (this.#closed) {
            listener();
            return () => undefined;
        }
        this.#closeListeners.add(listener);
        return () => this.#closeListeners.delete(listener);
    }

    close(): void {
        this.#writable.end();
        this.#close();
    }

    #receive(chunk: string): void {
        this.#buffer += chunk;
        let end = this.#buffer.indexOf("\0");
        while (end !== -1) {
            const text = this.#buffer.slice(0, end);
            this.#buffer = this.#buffer.slice(end + 1);
            end = this.#buffer.indexOf("\0");
            let message: unknown;
            try {
                message = JSON.parse(text);
            } catch {
                continue;
            }
            if (typeof message !== "object" || message === null) continue;
            this.#dispatch(message as Record<string, unknown>);
        }
    }

    #dispatch(message: Record<string, unknown>): void {
        if (typeof message.id === "number") {
            const pending = this.#pending.get(message.id);
            if (pending === undefined) return;
            this.#pending.delete(message.id);
            clearTimeout(pending.timer);
            const error = message.error as { message?: unknown } | undefined;
            if (error !== undefined) {
                pending.reject(
                    new CdpError(
                        pending.method,
                        typeof error.message === "string" ? error.message : "failed",
                    ),
                );
            } else {
                pending.resolve((message.result ?? {}) as Record<string, unknown>);
            }
            return;
        }
        if (typeof message.method !== "string") return;
        const event: CdpEvent = {
            method: message.method,
            params: (message.params ?? {}) as Record<string, unknown>,
            ...(typeof message.sessionId === "string" ? { sessionId: message.sessionId } : {}),
        };
        for (const listener of this.#listeners) {
            try {
                listener(event);
            } catch {
                // One listener's failure must not starve the others of events.
            }
        }
    }

    #close(): void {
        if (this.#closed) return;
        this.#closed = true;
        for (const pending of this.#pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new CdpError(pending.method, "The browser connection closed."));
        }
        this.#pending.clear();
        for (const listener of this.#closeListeners) listener();
        this.#closeListeners.clear();
    }
}
