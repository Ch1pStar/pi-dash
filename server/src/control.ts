// The service channel: one-shot diagnostic requests from the browser.
//
// The sample stream is one-way and free-running; this is the other half - the
// browser asking for something and waiting for an answer. It exists because the
// service screen needs fault codes and an ECU id, neither of which belongs in a
// 30Hz sample.
//
// Two things shape the design:
//
//  1. **A RESPONSE frame carries no service id.** The firmware forwards
//     `KWP2000Response.data`, which is everything *after* the response SID, so a
//     reply cannot be matched to its request by content. Requests are therefore
//     serialised - one in flight, the next queued behind it - and the reply is
//     whichever RESPONSE arrives first. Nothing else on the link produces one:
//     samples are SAMPLE frames and the heartbeat does not report.
//  2. **A failure can arrive in three shapes.** The Pico NACKs (EVENT
//     operation-failed) when the ECU rejects or times out, ACKs with a non-zero
//     status when it cannot even queue the command, and - when there is no ECU
//     session at all - only writes a log line, because core 0 drops the command
//     before it reaches the wire. All three are matched, so a dead link reports
//     itself in milliseconds instead of sitting out the timeout.

import { commands, EventCode } from './commands.ts';
import { parseDtcs, type Dtc } from './dtc.ts';
import { ProtoType, type ProtoFrame } from './proto.ts';
import type { SerialSource } from './sources.ts';

export interface ServiceResult {
    ok: boolean;
    error?: string;
    data?: Record<string, unknown>;
}

export interface ServiceBackend {
    /** True when answers are canned rather than from an ECU. */
    readonly mock: boolean;
    /** Every frame from the Pico, so replies can be matched to requests. */
    onFrame(frame: ProtoFrame): void;
    run(op: string, args: Record<string, any>): Promise<ServiceResult>;
}

export const SERVICE_OPS = [
    'connect',
    'disconnect',
    'ecu-id',
    'read-dtcs',
    'clear-dtcs',
    'start-logging',
    'stream-start',
    'stream-stop',
    // Answered by the bridge itself, never by a backend - see index.ts. It reads
    // the Pi, not the ECU, so there is nothing for MockControl to stand in for:
    // the board is equally real in replay mode.
    'system-info',
    // Likewise answered in index.ts, which is the only place holding both the
    // .ecu file and the port. Swaps the logged variable set for the health
    // screen's extra channels.
    'health-vars',
] as const;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** Printable ASCII only: the id field is padded with whatever the ECU felt like. */
function toText(bytes: Uint8Array): string {
    return Array.from(bytes)
        .map((byte) => (byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.'))
        .join('')
        .trim();
}

interface Waiter {
    match: (frame: ProtoFrame) => boolean;
    settle: (frame: ProtoFrame | null) => void;
}

export class PicoControl implements ServiceBackend {
    readonly mock = false;

    private port: SerialSource;
    private waiters: Waiter[] = [];
    /** Requests run one at a time; this is the tail of the queue. */
    private chain: Promise<unknown> = Promise.resolve();

    constructor(port: SerialSource) {
        this.port = port;
    }

    onFrame(frame: ProtoFrame): void {
        for (const waiter of [...this.waiters]) {
            if (waiter.match(frame)) waiter.settle(frame);
        }
    }

    private wait(match: (frame: ProtoFrame) => boolean, timeoutMs: number): Promise<ProtoFrame | null> {
        return new Promise((resolve) => {
            const waiter: Waiter = {
                match,
                settle: (frame) => {
                    clearTimeout(timer);
                    const index = this.waiters.indexOf(waiter);
                    if (index >= 0) this.waiters.splice(index, 1);
                    resolve(frame);
                },
            };
            const timer = setTimeout(() => waiter.settle(null), timeoutMs);
            this.waiters.push(waiter);
        });
    }

    /** Serialise: a second request queues rather than racing for the reply. */
    private serialise<T>(job: () => Promise<T>): Promise<T> {
        const result = this.chain.then(job, job);
        this.chain = result.catch(() => undefined);
        return result;
    }

    private logLine(frame: ProtoFrame): string {
        return Buffer.from(frame.data).toString('latin1');
    }

    /**
     * Send a KWP-carrying command and wait for the ECU's reply, or for any of
     * the three failure shapes described at the top of this file.
     */
    private kwp(command: Uint8Array, timeoutMs: number, what: string): Promise<ServiceResult> {
        return this.serialise(async () => {
            const settled = this.wait((frame) => {
                if (frame.type === ProtoType.Response) return true;
                if (frame.type === ProtoType.Ack) return frame.data[1] !== 0;
                if (frame.type === ProtoType.Event) {
                    return frame.data[0] === EventCode.OperationFailed ||
                           frame.data[0] === EventCode.LinkLost;
                }
                // Core 0 refuses commands with no session before anything is
                // queued, and says so only in the log.
                if (frame.type === ProtoType.Log) return /not connected/i.test(this.logLine(frame));
                return false;
            }, timeoutMs);

            this.port.write(command);
            const frame = await settled;

            if (!frame) return { ok: false, error: `${what}: no reply from the Pico` };
            if (frame.type === ProtoType.Response) {
                return { ok: true, data: { raw: hex(frame.data), bytes: Array.from(frame.data) } };
            }
            if (frame.type === ProtoType.Ack) {
                return { ok: false, error: `${what}: the Pico could not queue the command` };
            }
            if (frame.type === ProtoType.Log) {
                return { ok: false, error: 'no ECU session - connect first' };
            }
            if (frame.data[0] === EventCode.LinkLost) {
                return { ok: false, error: 'the ECU session dropped' };
            }
            // detail is the firmware's ResponseStatus: 2 is a 0x7F rejection.
            const detail = frame.data[1] ?? 0;
            return {
                ok: false,
                error: detail === 2
                    ? `${what}: the ECU rejected the request`
                    : `${what}: no usable reply (status ${detail})`,
            };
        });
    }

    /** Commands whose outcome is an event or a log line rather than ECU data. */
    private operation(
        command: Uint8Array,
        match: (frame: ProtoFrame) => boolean,
        timeoutMs: number,
        what: string,
    ): Promise<ServiceResult> {
        return this.serialise(async () => {
            const settled = this.wait(
                (frame) =>
                    match(frame) ||
                    (frame.type === ProtoType.Event &&
                        frame.data[0] === EventCode.OperationFailed),
                timeoutMs,
            );
            this.port.write(command);
            const frame = await settled;

            if (!frame) return { ok: false, error: `${what}: timed out` };
            if (frame.type === ProtoType.Event && frame.data[0] === EventCode.OperationFailed) {
                return { ok: false, error: `${what} failed` };
            }
            return { ok: true, data: {} };
        });
    }

    async run(op: string, args: Record<string, any>): Promise<ServiceResult> {
        const operationOk = (frame: ProtoFrame) =>
            frame.type === ProtoType.Event && frame.data[0] === EventCode.OperationOk;
        const logMatching = (pattern: RegExp) => (frame: ProtoFrame) =>
            frame.type === ProtoType.Log && pattern.test(this.logLine(frame));

        switch (op) {
            case 'ecu-id': {
                const result = await this.kwp(commands.ecuId(), 5000, 'read ECU id');
                if (!result.ok) return result;
                const bytes = Uint8Array.from(result.data!.bytes as number[]);
                return { ok: true, data: { ...result.data, id: toText(bytes) } };
            }

            case 'read-dtcs': {
                const result = await this.kwp(commands.readDtcs(), 8000, 'read fault codes');
                if (!result.ok) return result;
                const bytes = Uint8Array.from(result.data!.bytes as number[]);
                const report = parseDtcs(bytes);
                return { ok: true, data: { ...result.data, ...report } };
            }

            case 'clear-dtcs':
                // 0x14 answers with an empty body, so an ok result *is* the
                // whole answer. The screen re-reads afterwards to show it stuck.
                return this.kwp(commands.clearDtcs(), 10000, 'clear fault codes');

            case 'connect':
                // The 5-baud init alone is ~3s of line idle plus the handshake.
                return this.operation(commands.connect(), operationOk, 25000, 'connect');

            case 'disconnect':
                return this.operation(commands.disconnect(), operationOk, 5000, 'disconnect');

            case 'start-logging':
                return this.operation(
                    commands.startLogging(), logMatching(/handler ready/), 40000, 'install handler');

            case 'stream-start':
                return this.operation(
                    commands.streamStart(Number(args.intervalMs ?? 33)),
                    logMatching(/logger: streaming/), 5000, 'start streaming');

            case 'stream-stop': {
                // logger_stop() is silent when nothing was streaming, so a
                // timeout here means "already stopped", not a failure.
                const result = await this.operation(
                    commands.streamStop(), logMatching(/logger: stopped/), 2000, 'stop streaming');
                return result.ok ? result : { ok: true, data: { alreadyStopped: true } };
            }

            default:
                return { ok: false, error: `unknown service operation "${op}"` };
        }
    }
}

/**
 * Canned answers for replay mode, where there is no Pico to ask.
 *
 * This is not decoration: it is what makes the service screen developable and
 * demonstrable with nothing attached, which is the same reason ReplaySource
 * exists. The fault codes are the ECU's real bench set (see the firmware's
 * CLAUDE.md) encoded as ECU bytes and put through the *real* decoder, so the
 * screen sees the exact shape live data takes. Everything it answers is tagged
 * `mock: true` and the screen badges it, so it can never be mistaken for a car.
 */
export class MockControl implements ServiceBackend {
    readonly mock = true;

    private cleared = false;

    onFrame(): void {}

    private static readonly BENCH_DTCS: Array<[number, number]> = [
        [0x0113, 0x61], // IAT circuit high        - active, above max threshold
        [0x0118, 0x61], // coolant circuit high    - active, above max threshold
        [0x0562, 0x62], // system voltage low      - active, below min threshold
        [0x0600, 0x24], // serial communication    - history, no signal
        [0x0685, 0x64], // ECM power relay open    - active, no signal
        [0x0238, 0xe1], // boost sensor high       - active, above max, MIL on
    ];

    async run(op: string, args: Record<string, any>): Promise<ServiceResult> {
        // Roughly what the K-line costs, so the screen's pending states are
        // actually exercised rather than resolving in the same tick.
        await new Promise((resolve) => setTimeout(resolve, op === 'connect' ? 1500 : 350));

        switch (op) {
            case 'ecu-id': {
                const id = '8N0906018BP  0002';
                const bytes = Uint8Array.from(Array.from(id, (c) => c.charCodeAt(0)));
                return { ok: true, data: { id, raw: hex(bytes), bytes: Array.from(bytes), mock: true } };
            }

            case 'read-dtcs': {
                const list = this.cleared ? [] : MockControl.BENCH_DTCS;
                const bytes = new Uint8Array(1 + list.length * 3);
                bytes[0] = list.length;
                list.forEach(([raw, status], i) => {
                    bytes[1 + i * 3] = (raw >> 8) & 0xff;
                    bytes[2 + i * 3] = raw & 0xff;
                    bytes[3 + i * 3] = status;
                });
                return {
                    ok: true,
                    data: { raw: hex(bytes), ...parseDtcs(bytes), mock: true },
                };
            }

            case 'clear-dtcs':
                // The bench faults are real wiring faults, so a real ECU brings
                // them straight back. Mock keeps them cleared - the point here is
                // the screen's flow, not a simulation of the car.
                this.cleared = true;
                return { ok: true, data: { mock: true } };

            case 'connect':
            case 'disconnect':
            case 'start-logging':
            case 'stream-start':
            case 'stream-stop':
                return { ok: true, data: { mock: true } };

            default:
                return { ok: false, error: `unknown service operation "${op}"` };
        }
    }
}

export type { Dtc };
