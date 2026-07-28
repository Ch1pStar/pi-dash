// Where bytes come from: the Pico over a serial port, or a recorded capture.
//
// Both hand raw bytes to the same sink, so the decode path under test in replay
// is byte-for-byte the one used with real hardware.

import {
    close,
    constants as fsConstants,
    createReadStream,
    openSync,
    readFileSync,
    writeSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ProtoDecoder, ProtoType } from './proto.ts';

export type ByteSink = (bytes: Uint8Array) => void;

export interface Source {
    readonly description: string;
    start(sink: ByteSink): Promise<void>;
    stop(): Promise<void>;
}

/** Split a capture at COBS delimiters, keeping each delimiter with its frame. */
function splitFrames(bytes: Uint8Array): Uint8Array[] {
    const frames: Uint8Array[] = [];
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0x00) {
            frames.push(bytes.subarray(start, i + 1));
            start = i + 1;
        }
    }
    if (start < bytes.length) frames.push(bytes.subarray(start));
    return frames;
}

export interface ReplayOptions {
    loop?: boolean;
    /** 2 = twice as fast. Applies to the recorded timing. */
    speed?: number;
    /** Used when a frame carries no usable timestamp. */
    defaultIntervalMs?: number;
}

/**
 * Replays a capture at its recorded pace. This is what makes the dashboard
 * developable with no Pico, no ECU and no car attached.
 */
export class ReplaySource implements Source {
    readonly description: string;
    private timer: NodeJS.Timeout | null = null;
    private stopped = false;
    private readonly frames: Uint8Array[];
    private readonly delaysMs: number[];

    private readonly options: ReplayOptions;

    constructor(path: string, options: ReplayOptions = {}) {
        this.options = options;
        const bytes = new Uint8Array(readFileSync(path));
        this.frames = splitFrames(bytes);
        this.delaysMs = this.deriveTiming();
        this.description = `replay ${path} (${this.frames.length} frames)`;
    }

    /** Recover inter-frame timing from the sample timestamps in the capture. */
    private deriveTiming(): number[] {
        const fallback = this.options.defaultIntervalMs ?? 50;
        const timestamps: (number | null)[] = this.frames.map((frame) => {
            const decoder = new ProtoDecoder();
            let stamp: number | null = null;
            for (const byte of frame) {
                const decoded = decoder.pushByte(byte);
                if (decoded && decoded.type === ProtoType.Sample && decoded.data.length >= 6) {
                    const view = new DataView(
                        decoded.data.buffer,
                        decoded.data.byteOffset,
                        decoded.data.byteLength,
                    );
                    stamp = view.getUint32(2, false);
                }
            }
            return stamp;
        });

        const speed = this.options.speed && this.options.speed > 0 ? this.options.speed : 1;
        return timestamps.map((stamp, i) => {
            const previous = i > 0 ? timestamps[i - 1] : null;
            const delta = stamp !== null && previous !== null ? stamp - previous : fallback;
            return Math.max(0, delta) / speed;
        });
    }

    async start(sink: ByteSink): Promise<void> {
        let index = 0;

        const step = () => {
            if (this.stopped) return;

            if (index >= this.frames.length) {
                if (!this.options.loop) return;
                index = 0;
            }

            sink(this.frames[index]);
            const delay = this.delaysMs[index] ?? 50;
            index++;
            this.timer = setTimeout(step, delay);
        };

        step();
    }

    async stop(): Promise<void> {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
    }
}

/** The Pico over a UART. serialport is imported lazily so replay-only setups
 *  never need its native build to succeed. */
/**
 * Reads the port through plain `fs` on an fd, with `stty` doing the line setup.
 *
 * This exists because `serialport`'s native binding **writes but never reads**
 * on the Pi 5 (measured 2026-07-28, Node 26 / arm64 / kernel 6.18, serialport
 * 12 and 13 alike): the Pico answered a command sent through it while its own
 * `data` event stayed silent, and a plain `fs` read of the same device returned
 * every byte. A dashboard that cannot read the ECU is no dashboard, so the
 * deployment target does not depend on that binding.
 */
class RawTtyPort {
    private fd: number | null = null;
    private stream: import('node:fs').ReadStream | null = null;

    open(path: string, baudRate: number, sink: ByteSink): void {
        // Raw, no echo, no flow control, and a read that returns as soon as one
        // byte is there — anything else would batch frames into latency.
        execFileSync('stty', [
            '-F', path,
            'raw', '-echo', '-echoe', '-echok', '-crtscts', 'clocal',
            'min', '1', 'time', '0',
            String(baudRate),
        ]);

        // O_NOCTTY: a bridge started from a shell must not adopt the ECU link as
        // its controlling terminal.
        this.fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_NOCTTY);
        this.stream = createReadStream('', { fd: this.fd, autoClose: false });
        this.stream.on('data', (chunk) => sink(new Uint8Array(chunk as Buffer)));
        this.stream.on('error', (error: Error) => console.error(`[serial] ${error.message}`));
    }

    write(bytes: Uint8Array): void {
        if (this.fd !== null) writeSync(this.fd, bytes);
    }

    close(): void {
        this.stream?.destroy();
        this.stream = null;

        // autoClose is false, so destroying the stream does not close the fd.
        //
        // Asynchronous close, not closeSync: closing a tty fd waits for a read
        // already in flight, and that read is a blocking one on a port that may
        // never send another byte. closeSync would park the *main thread* there,
        // which stops the event loop, which stops even a shutdown failsafe timer
        // from firing - Ctrl-C printed its summary and then hung forever
        // (measured 2026-07-28). Async, the wait happens in the threadpool and
        // the process stays responsive enough to exit.
        if (this.fd !== null) close(this.fd, () => {});
        this.fd = null;
    }
}

export class SerialSource implements Source {
    readonly description: string;
    private port: any = null;
    private raw: RawTtyPort | null = null;

    private readonly path: string;
    private readonly baudRate: number;

    constructor(path: string, baudRate: number) {
        this.path = path;
        this.baudRate = baudRate;
        this.description = `serial ${path} @ ${baudRate}`;
    }

    async start(sink: ByteSink): Promise<void> {
        // Linux gets the dependency-free path; `serialport` stays for Windows
        // development, where there is no stty and the binding works.
        if (process.platform === 'linux') {
            this.raw = new RawTtyPort();
            this.raw.open(this.path, this.baudRate, sink);
            return;
        }

        const { SerialPort } = await import('serialport');
        this.port = new SerialPort({ path: this.path, baudRate: this.baudRate });
        this.port.on('data', (chunk: Buffer) => sink(new Uint8Array(chunk)));
        this.port.on('error', (error: Error) => {
            console.error(`[serial] ${error.message}`);
        });
    }

    async stop(): Promise<void> {
        if (this.raw) {
            this.raw.close();
            this.raw = null;
            return;
        }
        await new Promise<void>((resolve) => this.port?.close(() => resolve()) ?? resolve());
    }

    /** Send a framed command back to the Pico. */
    write(bytes: Uint8Array): void {
        if (this.raw) {
            this.raw.write(bytes);
            return;
        }
        this.port?.write(Buffer.from(bytes));
    }
}
