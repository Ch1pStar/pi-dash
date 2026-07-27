// Commands sent to the Pico.
//
// The opcode values are the firmware's CommandId enum
// (k_line_kwp/src/host/command.h) and must stay in step with it - there is no
// handshake that would catch a mismatch, the Pico would simply do the wrong
// thing. A CMD frame is [CommandId][args]; scalars are 4 bytes big-endian.

import { encodeFrame, ProtoType } from './proto.ts';
import { addressBytes, type EcuVariable } from './ecu.ts';

export const CommandId = {
    None: 0,
    Connect: 1,
    Disconnect: 2,
    EcuId: 3,
    ReadDtcs: 4,
    ClearDtcs: 5,
    DiagSession: 6,
    LoadHandler: 7,
    StartLogging: 8,
    ReadLog: 9,
    StreamStart: 10,
    StreamStop: 11,
    SetLogVars: 12,
    DumpMemory: 13,
    RawKwp: 14,
    RawDump: 15,
    SetHeartbeat: 16,
    SetBaud: 17,
} as const;
export type CommandId = (typeof CommandId)[keyof typeof CommandId];

export const CommandName: Record<number, string> = Object.fromEntries(
    Object.entries(CommandId).map(([name, id]) => [id, name]),
);

/** Firmware CommandStatus. */
export const CommandStatus: Record<number, string> = {
    0: 'ok',
    1: 'unknown command',
    2: 'queue full',
};

/** PROTO_EVENT codes (proto.h). */
export const EventCode = {
    LinkLost: 0x01,
    OperationOk: 0x02,
    OperationFailed: 0x03,
} as const;

function frame(id: number, args: Uint8Array = new Uint8Array(0)): Uint8Array {
    const payload = new Uint8Array(1 + args.length);
    payload[0] = id;
    payload.set(args, 1);
    return encodeFrame(ProtoType.Command, 0, payload);
}

function be32(value: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value >>> 0, false);
    return out;
}

export const commands = {
    connect: () => frame(CommandId.Connect),
    disconnect: () => frame(CommandId.Disconnect),
    startLogging: () => frame(CommandId.StartLogging),
    readLog: () => frame(CommandId.ReadLog),
    streamStop: () => frame(CommandId.StreamStop),

    // Diagnostics, for the service screen. The Pico turns each of these into one
    // KWP request and forwards the reply verbatim as a RESPONSE frame - it does
    // not decode them, which is why server/src/dtc.ts exists.
    ecuId: () => frame(CommandId.EcuId),
    readDtcs: () => frame(CommandId.ReadDtcs),
    clearDtcs: () => frame(CommandId.ClearDtcs),

    /** intervalMs 0 means "as fast as the K-line allows". */
    streamStart: (intervalMs: number) => frame(CommandId.StreamStart, be32(intervalMs)),

    setHeartbeat: (ms: number) => frame(CommandId.SetHeartbeat, be32(ms)),

    /**
     * Tell the Pico which variables to log. This is the point of the whole
     * arrangement: the host has the .ecu file, so the host chooses. The Pico
     * only needs the addresses - bit 0x40 on the first byte tells it a variable
     * is 2 bytes wide, which is all it needs to frame a sample.
     */
    setLogVars: (variables: EcuVariable[]) => {
        // The firmware sends this as an extended-length frame, so the KWP header
        // is no longer the limit; ME7_MAX_LOG_VARS (32) is, bounded by the
        // inter-core message size. Verified to 24 variables on the bench.
        if (variables.length > 32) {
            throw new Error(
                `${variables.length} logged variables exceeds the firmware's limit of 32`,
            );
        }
        const args = new Uint8Array(variables.length * 3);
        variables.forEach((variable, i) => args.set(addressBytes(variable), i * 3));
        return frame(CommandId.SetLogVars, args);
    },
};
