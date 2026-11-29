import { describe, expect, it } from "vitest";

import type { MessageDeltaPayload } from "../sources/protocol/events.js";
import type { AgentMessage, Message } from "../sources/protocol/messages.js";
import {
    MESSAGE_PARTIAL_GRACE_MS,
    MESSAGE_STREAM_BUFFER_LIMIT,
    type MessageStream,
    type MessageStreamEvent,
    messageStreamRereadDue,
    reduceMessageStream,
} from "../sources/reduceMessageStream.js";

const ids = { agentId: "agent1", runId: "run1" };

/** One producer of one message: it numbers its deltas and remembers the copy at every `seq`. */
class Producer {
    readonly blocks = ["", ""];
    readonly copies: AgentMessage[] = [this.message()];
    seq = 0;

    message(): AgentMessage {
        return {
            content: [
                { text: this.blocks[0]!, type: "reasoning" },
                { text: this.blocks[1]!, type: "text" },
            ],
            createdAt: 1,
            id: "message1",
            metadata: {},
            role: "agent",
        };
    }

    created(): MessageStreamEvent {
        return { payload: { ...ids, message: this.copies[0]! }, type: "message.created" };
    }

    delta(append: string, blockIndex = 1): MessageStreamEvent & { type: "message.delta" } {
        const offset = this.blocks[blockIndex]!.length;
        this.blocks[blockIndex] += append;
        this.seq += 1;
        this.copies.push(this.message());
        return {
            payload: { ...ids, append, blockIndex, messageId: "message1", offset, seq: this.seq },
            type: "message.delta",
        };
    }

    partial(seq = this.seq): MessageStreamEvent {
        return { payload: { ...ids, message: this.copies[seq]!, seq }, type: "message.partial" };
    }

    updated(seq = this.seq): MessageStreamEvent {
        return { payload: { ...ids, message: this.copies[seq]!, seq }, type: "message.updated" };
    }
}

/** Merges consecutive deltas of one block, as a relay's outbox does while it is slow. */
function merged(deltas: readonly MessageStreamEvent[]): MessageStreamEvent {
    const payloads = deltas.map((delta) => (delta as { payload: MessageDeltaPayload }).payload);
    const first = payloads[0]!;
    return {
        payload: {
            ...first,
            append: payloads.map((payload) => payload.append).join(""),
            firstSeq: first.seq!,
            seq: payloads.at(-1)!.seq!,
        },
        type: "message.delta",
    };
}

function run(
    events: readonly MessageStreamEvent[],
    stream?: MessageStream,
    now = 0,
): MessageStream {
    return events.reduce<MessageStream | undefined>(
        (current, event) => reduceMessageStream(current, event, now),
        stream,
    )!;
}

function live(stream: MessageStream): Extract<MessageStream, { status: "live" }> {
    if (stream.status !== "live") throw new Error(`Expected a live stream, not ${stream.status}.`);
    return stream;
}

function textOf(message: Message | undefined): string | undefined {
    const block = message?.content[1];
    return block?.type === "text" ? block.text : undefined;
}

describe("message streams", () => {
    it("applies numbered deltas in order", () => {
        const producer = new Producer();
        const stream = live(
            run([producer.created(), producer.delta("Hello"), producer.delta(", world")]),
        );
        expect(stream).toMatchObject({ applied: 2, buffered: [], dirtySince: null });
        expect(stream.message).toEqual(producer.message());
    });

    it("decides by seq, not by offset: a duplicate that would fit is still a duplicate", () => {
        const producer = new Producer();
        const first = producer.delta("ab");
        const second = producer.delta("ab");
        const stream = run([producer.created(), first, second]);
        // The first delta again, at an offset that would fit the copy's end, adds nothing.
        const replayed = run([{ ...first, payload: { ...first.payload, offset: 4 } }], stream);
        expect(replayed).toBe(stream);
        expect(textOf(live(replayed).message)).toBe("abab");
    });

    it("sees a lost delta that the next delta's offset cannot show", () => {
        const producer = new Producer();
        const created = producer.created();
        const thinking = producer.delta("Thinking", 0);
        producer.delta(" more", 0); // lost
        // The answer starts its own block at offset 0, which fits any copy.
        const answer = producer.delta("Answer", 1);

        const stream = live(run([created, thinking, answer]));
        expect(stream).toMatchObject({ applied: 1 });
        expect(stream.dirtySince).not.toBeNull();
        expect(textOf(stream.message)).toBe("");
    });

    it("keeps the text through a gap, then heals from a late partial and the held deltas", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("one ");
        producer.delta("two "); // lost
        const three = producer.delta("three ");
        const four = producer.delta("four");

        const gapped = live(run([created, one, three, four], undefined, 1_000));
        expect(gapped).toMatchObject({ applied: 1, dirtySince: 1_000 });
        expect(gapped.buffered.map((delta) => delta.seq)).toEqual([3, 4]);
        expect(textOf(gapped.message)).toBe("one ");

        // The partial holds seq 2 only; the held deltas after it apply without another partial.
        const healed = live(run([producer.partial(2)], gapped));
        expect(healed).toMatchObject({ applied: 4, buffered: [], dirtySince: null });
        expect(healed.message).toEqual(producer.message());
    });

    it("accepts a partial before its deltas and drops them as duplicates", () => {
        const producer = new Producer();
        const created = producer.created();
        const deltas = [producer.delta("a"), producer.delta("b"), producer.delta("c")];
        const early = producer.partial(3);
        const after = producer.delta("d");

        const stream = live(run([created, deltas[0]!, early, deltas[1]!, deltas[2]!, after]));
        expect(stream).toMatchObject({ applied: 4, dirtySince: null });
        expect(textOf(stream.message)).toBe("abcd");
    });

    it("ignores a clean copy's partial that is not newer, wherever it lands", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("a");
        const between = producer.partial(1);
        const two = producer.delta("b");
        const stale = producer.partial(1);

        const stream = run([created, one, between, two]);
        expect(live(stream).applied).toBe(2);
        expect(run([stale], stream)).toBe(stream);
        // While clean, a partial at the copy's own seq changes nothing either.
        expect(run([producer.partial(2)], stream)).toBe(stream);
    });

    it("accepts a partial at the copy's own seq while dirty", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("a");
        producer.delta("b"); // lost
        const three = producer.delta("c");
        const dirty = run([created, one, three]);
        expect(live(dirty).dirtySince).not.toBeNull();

        // It holds no new text, but it is still the copy to try the held deltas against.
        const retried = live(run([producer.partial(1)], dirty, 5));
        expect(retried).toMatchObject({ applied: 1, dirtySince: 5 });
        expect(retried.buffered.map((delta) => delta.seq)).toEqual([3]);
    });

    it("applies a merged range, and only its part past the copy on overlap", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("one ");
        const range = [producer.delta("two "), producer.delta("three "), producer.delta("four")];

        const whole = live(run([created, one, merged(range)]));
        expect(whole).toMatchObject({ applied: 4, dirtySince: null });
        expect(textOf(whole.message)).toBe("one two three four");

        // The copy already holds seq 2 and 3: only "four" is new.
        const overlapping = live(run([created, one, range[0]!, range[1]!, merged(range)]));
        expect(overlapping).toMatchObject({ applied: 4, dirtySince: null });
        expect(textOf(overlapping.message)).toBe("one two three four");

        // A range past a missing seq is a gap.
        const gapped = live(run([created, merged(range)]));
        expect(gapped).toMatchObject({ applied: 0 });
        expect(gapped.dirtySince).not.toBeNull();
    });

    it("treats an overlapping range whose text cannot continue the copy as a gap", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("one ");
        const range = [producer.delta("two "), producer.delta("three ")];
        const conflicting = merged(range) as {
            payload: MessageDeltaPayload;
            type: "message.delta";
        };

        const stream = live(
            run([
                created,
                one,
                range[0]!,
                { ...conflicting, payload: { ...conflicting.payload, append: "TWO three " } },
            ]),
        );
        expect(stream).toMatchObject({ applied: 2 });
        expect(stream.dirtySince).not.toBeNull();
        expect(textOf(stream.message)).toBe("one two ");
    });

    it("holds at most the newest deltas while waiting", () => {
        const producer = new Producer();
        const created = producer.created();
        producer.delta("lost");
        const later = Array.from({ length: MESSAGE_STREAM_BUFFER_LIMIT + 10 }, () =>
            producer.delta("x"),
        );
        const stream = live(run([created, ...later]));
        expect(stream.buffered).toHaveLength(MESSAGE_STREAM_BUFFER_LIMIT);
        expect(stream.buffered[0]?.seq).toBe(12);

        // A partial newer than the dropped ones still heals everything held.
        const healed = live(run([producer.partial(11)], stream));
        expect(healed).toMatchObject({ applied: producer.seq, dirtySince: null });
        expect(healed.message).toEqual(producer.message());
    });

    it("lets the final message.updated win over a partial or delta racing it", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("a");
        const late = producer.partial(1);
        const lateDelta = producer.delta("b");
        const final = producer.updated();

        // The final copy arrived while the client still held seq 1 and had lost seq 2.
        const settled = run([created, one, final, late, lateDelta]);
        expect(live(settled)).toMatchObject({ applied: 2, dirtySince: null });
        expect(live(settled).message).toEqual(producer.message());

        // Once the run finished nothing streamed can change the message.
        const finished = run([{ type: "run.finished" }, producer.partial(2)], settled);
        expect(finished).toEqual({ dirty: false, message: producer.message(), status: "settled" });
        expect(run([producer.delta("c")], finished)).toBe(finished);
    });

    it("mends a dirty message from message.updated, which is never stale", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("a");
        producer.delta("b"); // lost
        const three = producer.delta("c");
        const updated = producer.updated(2);

        const stream = live(run([created, one, three, updated]));
        expect(stream).toMatchObject({ applied: 3, dirtySince: null });
        expect(textOf(stream.message)).toBe("abc");
    });

    it("keeps a message deleted mid-stream gone until it is created again", () => {
        const producer = new Producer();
        const created = producer.created();
        const one = producer.delta("discarded");
        const deleted = run([
            created,
            one,
            { payload: { ...ids, messageId: "message1" }, type: "message.deleted" },
        ]);
        expect(deleted).toEqual({ status: "deleted" });
        expect(run([producer.delta("late"), producer.partial()], deleted)).toBe(deleted);

        // The restarted stream numbers from 1 again.
        const again = new Producer();
        const restarted = live(run([again.created(), again.delta("fresh")], deleted));
        expect(restarted).toMatchObject({ applied: 1, dirtySince: null });
        expect(textOf(restarted.message)).toBe("fresh");
    });

    it("never lets a replayed creation wipe a copy that has grown", () => {
        const producer = new Producer();
        const created = producer.created();
        const stream = run([created, producer.delta("kept")]);
        expect(run([created], stream)).toBe(stream);
    });

    it("joins mid-stream from a partial when it saw no creation", () => {
        const producer = new Producer();
        producer.created();
        producer.delta("a");
        const missed = producer.delta("b");
        const unknown = live(run([missed]));
        expect(unknown.dirtySince).not.toBeNull();

        const joined = live(run([producer.partial(), producer.delta("c")], unknown));
        expect(joined).toMatchObject({ applied: 3, dirtySince: null });
        expect(textOf(joined.message)).toBe("abc");
    });

    it("applies deltas by offset alone while no seq is known", () => {
        const producer = new Producer();
        const created = producer.created();
        const { payload: first } = producer.delta("Hel");
        const { payload: second } = producer.delta("lo");
        const unnumbered = (payload: MessageDeltaPayload): MessageStreamEvent => {
            const { seq: _seq, ...rest } = payload;
            return { payload: rest, type: "message.delta" };
        };

        // An older daemon: no seq anywhere, so deltas apply and replay by offset as before.
        const old = live(run([created, unnumbered(first), unnumbered(second), unnumbered(second)]));
        expect(old).toMatchObject({ applied: null, dirtySince: null });
        expect(textOf(old.message)).toBe("Hello");

        // A history read carries no seq; the next numbered delta sets it again.
        const history: MessageStreamEvent = {
            payload: { ...ids, message: producer.copies[2]! },
            type: "message.updated",
        };
        const reread = live(run([created, history, producer.delta("!")]));
        expect(reread).toMatchObject({ applied: 3, dirtySince: null });
        expect(textOf(reread.message)).toBe("Hello!");
    });

    it("says when a dirty message must be read from history", () => {
        const producer = new Producer();
        const created = producer.created();
        producer.delta("lost");
        const dirty = run([created, producer.delta("held")], undefined, 1_000);

        expect(messageStreamRereadDue(dirty, 1_000 + MESSAGE_PARTIAL_GRACE_MS - 1)).toBe(false);
        expect(messageStreamRereadDue(dirty, 1_000 + MESSAGE_PARTIAL_GRACE_MS)).toBe(true);
        // Without capabilities.messagePartials no partial will come: the caller's short delay.
        expect(messageStreamRereadDue(dirty, 1_300, 300)).toBe(true);
        // A run that finishes dirty is read at once; a clean one never.
        expect(messageStreamRereadDue(run([{ type: "run.finished" }], dirty), 0)).toBe(true);
        expect(messageStreamRereadDue(run([created]), Number.MAX_SAFE_INTEGER)).toBe(false);
    });
});

/** A small deterministic generator, so a failing seed reproduces. */
function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
    };
}

describe("message stream interleavings", () => {
    it("converges to the producer's text for any interleaving of its deltas and partials", () => {
        for (let seed = 1; seed <= 2_000; seed += 1) {
            const next = random(seed);
            const producer = new Producer();
            const created = producer.created();

            // The producer streams reasoning, then text, and snapshots a partial now and then.
            const deltas: (MessageStreamEvent & { type: "message.delta" })[] = [];
            const partials: MessageStreamEvent[] = [];
            const count = 1 + Math.floor(next() * 40);
            for (let index = 0; index < count; index += 1) {
                const blockIndex = index < count / 3 ? 0 : 1;
                deltas.push(producer.delta(`${String(index)}·`, blockIndex));
                if (next() < 0.2) partials.push(producer.partial());
            }
            const lossy = next() < 0.5;
            if (lossy) partials.push(producer.partial());

            // Deltas stay in order among themselves, but some are lost and runs of one block merge.
            const delivered: MessageStreamEvent[] = [];
            for (let index = 0; index < deltas.length; ) {
                if (lossy && next() < 0.15) {
                    index += 1;
                    continue;
                }
                let end = index + 1;
                while (
                    end < deltas.length &&
                    deltas[end]!.payload.blockIndex === deltas[index]!.payload.blockIndex &&
                    next() < 0.3
                ) {
                    end += 1;
                }
                const run = deltas.slice(index, end);
                delivered.push(run.length === 1 ? run[0]! : merged(run));
                index = end;
            }
            // Partials land anywhere: before, between, or after the deltas they hold.
            for (const partial of partials) {
                delivered.splice(Math.floor(next() * (delivered.length + 1)), 0, partial);
            }

            let stream: MessageStream | undefined = reduceMessageStream(undefined, created, 0);
            for (const event of delivered) {
                stream = reduceMessageStream(stream, event, 0);
                // Whatever the client holds is exactly the producer's copy at that seq.
                const current = live(stream);
                expect(current.message, `seed ${String(seed)}`).toEqual(
                    producer.copies[current.applied!],
                );
            }
            const final = live(stream);
            expect(final.applied, `seed ${String(seed)}`).toBe(producer.seq);
            expect(final.dirtySince, `seed ${String(seed)}`).toBeNull();
            expect(final.message, `seed ${String(seed)}`).toEqual(producer.message());
        }
    });
});
