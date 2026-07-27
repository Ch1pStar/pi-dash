// Where bytes come from: the Pico over a serial port, or a recorded capture.
//
// Both hand raw bytes to the same sink, so the decode path under test in replay
// is byte-for-byte the one used with real hardware.

import { readFileSync } from 'node:fs';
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
export class SerialSource implements Source {
    readonly description: string;
    private port: any = null;

    private readonly path: string;
    private readonly baudRate: number;

    constructor(path: string, baudRate: number) {
        this.path = path;
        this.baudRate = baudRate;
        this.description = `serial ${path} @ ${baudRate}`;
    }

    async start(sink: ByteSink): Promise<void> {
        const { SerialPort } = await import('serialport');
        this.port = new SerialPort({ path: this.path, baudRate: this.baudRate });
        this.port.on('data', (chunk: Buffer) => sink(new Uint8Array(chunk)));
        this.port.on('error', (error: Error) => {
            console.error(`[serial] ${error.message}`);
        });
    }

    async stop(): Promise<void> {
        await new Promise<void>((resolve) => this.port?.close(() => resolve()) ?? resolve());
    }

    /** Send a framed command back to the Pico. */
    write(bytes: Uint8Array): void {
        this.port?.write(Buffer.from(bytes));
    }
}
