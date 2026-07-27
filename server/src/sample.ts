// Turning a SAMPLE frame's bytes into physical values and the browser's layout.

import { DASH_SLOTS, LOGGED_VARS, SLOT_SOURCE, type LoggedVar } from './config.ts';
import { toPhysical, type EcuVariable, type EcuVariables } from './ecu.ts';

export interface Sample {
    seq: number;
    timestampMs: number;
    /** Physical values by variable name. */
    values: Record<string, number>;
    /** Raw ECU bytes, kept for logging and debugging. */
    raw: Uint8Array;
}

export class SampleDecoder {
    private readonly layout: EcuVariable[];

    /** Bytes a sample should contain, from the variable widths alone. */
    readonly sampleSize: number;

    constructor(ecu: EcuVariables, vars: readonly LoggedVar[] = LOGGED_VARS) {
        this.layout = vars.map((name) => {
            const variable = ecu.get(name);
            if (!variable) {
                throw new Error(`variable "${name}" is not in the .ecu file`);
            }
            return variable;
        });
        this.sampleSize = this.layout.reduce((total, v) => total + v.size, 0);
    }

    /** Frame payload is [seq:2 BE][t_ms:4 BE][values...]. */
    decode(payload: Uint8Array): Sample | null {
        if (payload.length < 6) return null;

        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const seq = view.getUint16(0, false);
        const timestampMs = view.getUint32(2, false);
        const raw = payload.subarray(6);

        const values: Record<string, number> = {};
        let offset = 0;
        for (const variable of this.layout) {
            if (offset + variable.size > raw.length) break;

            // Little-endian for 2-byte variables, matching how the reference
            // implementation reads them (me7log uses readUIntLE).
            const value =
                variable.size === 2
                    ? raw[offset] | (raw[offset + 1] << 8)
                    : raw[offset];

            values[variable.name] = toPhysical(value, variable);
            offset += variable.size;
        }

        return { seq, timestampMs, values, raw };
    }
}

/**
 * Pack into the Float32Array the browser reads by index. Missing variables
 * become -1, which is the "no data" value DataClient already understands.
 */
export function toDashFrame(sample: Sample): Float32Array {
    const out = new Float32Array(DASH_SLOTS.length);
    DASH_SLOTS.forEach((slot, index) => {
        const value = sample.values[SLOT_SOURCE[slot]];
        out[index] = value === undefined ? -1 : value;
    });
    return out;
}
