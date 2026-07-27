// Wire framing for the Pico link. This is a direct port of the firmware's
// src/host/proto.c - the two must agree byte for byte, which test/vectors.json
// enforces (those vectors are emitted by the C encoder itself).
//
//   frame   = COBS(payload) 0x00
//   payload = [type][seq][data...][crc16:2]   CRC16-CCITT, poly 0x1021, init 0xFFFF

export const PROTO_MAX_PAYLOAD = 136;
export const PROTO_MAX_FRAME = PROTO_MAX_PAYLOAD + Math.floor(PROTO_MAX_PAYLOAD / 254) + 2;

// A const object rather than an enum: Node runs these files by stripping types,
// and an enum is real runtime code, not a type annotation.
export const ProtoType = {
    Sample: 0x10,
    Event: 0x11,
    Log: 0x12,
    Response: 0x13,
    Command: 0x20,
    Ack: 0x21,
} as const;
export type ProtoType = (typeof ProtoType)[keyof typeof ProtoType];

export interface ProtoFrame {
    type: number;
    seq: number;
    data: Uint8Array;
}

export function crc16(data: Uint8Array): number {
    let crc = 0xffff;
    for (const byte of data) {
        crc ^= byte << 8;
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
    }
    return crc & 0xffff;
}

function cobsEncode(input: Uint8Array): Uint8Array {
    const out = new Uint8Array(input.length + Math.floor(input.length / 254) + 2);
    let write = 1;
    let codePosition = 0;
    let code = 1;

    for (let i = 0; i < input.length; i++) {
        if (input[i] !== 0) {
            out[write++] = input[i];
            code++;
        }
        if (input[i] === 0 || code === 0xff) {
            out[codePosition] = code;
            code = 1;
            codePosition = write;
            if (input[i] === 0 || i + 1 < input.length) write++;
        }
    }
    out[codePosition] = code;
    return out.subarray(0, write);
}

/** Returns null when the block is malformed. */
function cobsDecode(input: Uint8Array, maxOut: number): Uint8Array | null {
    const out = new Uint8Array(maxOut);
    let read = 0;
    let written = 0;
    let code = 0xff;
    let block = 0;

    while (read < input.length) {
        if (block !== 0) {
            if (written >= maxOut) return null;
            out[written++] = input[read++];
        } else {
            block = input[read++];
            if (block === 0) return null; // a zero code byte cannot occur in COBS
            if (code !== 0xff) {
                if (written >= maxOut) return null;
                out[written++] = 0;
            }
            code = block;
        }
        block--;
    }
    return out.subarray(0, written);
}

/** Encode one frame including its trailing delimiter. */
export function encodeFrame(type: number, seq: number, data: Uint8Array): Uint8Array {
    const payloadLength = 2 + data.length + 2;
    if (payloadLength > PROTO_MAX_PAYLOAD) {
        throw new Error(`payload of ${data.length} bytes exceeds the frame limit`);
    }

    const payload = new Uint8Array(payloadLength);
    payload[0] = type;
    payload[1] = seq;
    payload.set(data, 2);

    const crc = crc16(payload.subarray(0, 2 + data.length));
    payload[2 + data.length] = (crc >> 8) & 0xff;
    payload[2 + data.length + 1] = crc & 0xff;

    const encoded = cobsEncode(payload);
    const frame = new Uint8Array(encoded.length + 1);
    frame.set(encoded, 0);
    frame[encoded.length] = 0x00;
    return frame;
}

export interface DecoderStats {
    crcErrors: number;
    overflowErrors: number;
    shortFrames: number;
    framesDecoded: number;
}

/**
 * Byte-at-a-time decoder. Anything malformed is dropped at the next delimiter,
 * which is what makes joining a stream mid-frame recoverable.
 */
export class ProtoDecoder {
    private buffer = new Uint8Array(PROTO_MAX_FRAME);
    private length = 0;
    private overflow = false;

    readonly stats: DecoderStats = {
        crcErrors: 0,
        overflowErrors: 0,
        shortFrames: 0,
        framesDecoded: 0,
    };

    reset(): void {
        this.length = 0;
        this.overflow = false;
    }

    /** Feed bytes; returns every complete, CRC-checked frame they contained. */
    push(bytes: Uint8Array): ProtoFrame[] {
        const frames: ProtoFrame[] = [];
        for (const byte of bytes) {
            const frame = this.pushByte(byte);
            if (frame) frames.push(frame);
        }
        return frames;
    }

    pushByte(byte: number): ProtoFrame | null {
        if (byte !== 0x00) {
            if (this.length < this.buffer.length) {
                this.buffer[this.length++] = byte;
            } else if (!this.overflow) {
                this.overflow = true;
                this.stats.overflowErrors++;
            }
            return null;
        }

        const rawLength = this.length;
        const wasOverflow = this.overflow;
        this.reset();

        if (wasOverflow || rawLength === 0) return null;

        const payload = cobsDecode(this.buffer.subarray(0, rawLength), PROTO_MAX_PAYLOAD);
        if (!payload || payload.length < 4) {
            this.stats.shortFrames++;
            return null;
        }

        const bodyLength = payload.length - 2;
        const received = (payload[bodyLength] << 8) | payload[bodyLength + 1];
        if (received !== crc16(payload.subarray(0, bodyLength))) {
            this.stats.crcErrors++;
            return null;
        }

        this.stats.framesDecoded++;
        return {
            type: payload[0],
            seq: payload[1],
            data: payload.subarray(2, bodyLength),
        };
    }
}
