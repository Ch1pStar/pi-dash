// Parser for ME7Logger .ecu characteristic files.
//
// The [Measurements] section is one variable per line:
//   name , {alias} , 0xADDR, size, bitmask, {unit}, S, I, A, B, {comment}
// with
//   normal  conversion: phys = A * raw - B
//   inverse conversion: phys = A / (raw - B)
//
// This is the only place that knows how to turn ECU bytes into physical values.
// The firmware deliberately does not: it derives a sample's *width* from the
// address list and passes the raw bytes through untouched.

import { readFileSync } from 'node:fs';

export interface EcuVariable {
    name: string;
    alias: string;
    address: number;
    size: number;
    unit: string;
    signed: boolean;
    inverse: boolean;
    a: number;
    b: number;
    comment: string;
}

export type EcuVariables = Map<string, EcuVariable>;

export function loadEcuFile(path: string): EcuVariables {
    // The German comments are latin-1, not UTF-8; reading as utf-8 corrupts them
    // and can swallow line content.
    const text = readFileSync(path, 'latin1');
    const variables: EcuVariables = new Map();

    let inMeasurements = false;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('[')) {
            inMeasurements = line.toLowerCase().startsWith('[measurements]');
            continue;
        }
        if (!inMeasurements || line.length === 0 || line.startsWith(';')) continue;

        const parts = line.split(',').map((part) => part.trim());
        if (parts.length < 10) continue;

        const address = Number.parseInt(parts[2], 16);
        if (!Number.isFinite(address)) continue;

        const braced = (value: string) => value.replace(/^\{/, '').replace(/\}.*$/, '').trim();

        variables.set(parts[0], {
            name: parts[0],
            alias: braced(parts[1]),
            address,
            size: Number.parseInt(parts[3], 10),
            unit: braced(parts[5]),
            signed: parts[6] === '1',
            inverse: parts[7] === '1',
            a: Number.parseFloat(parts[8]),
            b: Number.parseFloat(parts[9]),
            comment: braced(parts.slice(10).join(',')),
        });
    }

    return variables;
}

export function toPhysical(raw: number, variable: EcuVariable): number {
    if (variable.signed) {
        const limit = variable.size === 2 ? 0x8000 : 0x80;
        if (raw >= limit) raw -= limit * 2;
    }
    return variable.inverse ? variable.a / (raw - variable.b) : variable.a * raw - variable.b;
}

/** Inverse of toPhysical, for building synthetic captures. */
export function toRaw(physical: number, variable: EcuVariable): number {
    const raw = variable.inverse
        ? variable.a / physical + variable.b
        : (physical + variable.b) / variable.a;

    const max = variable.size === 2 ? 0xffff : 0xff;
    return Math.max(0, Math.min(max, Math.round(raw)));
}

/**
 * The 3-byte address as the 0xB7 variable list wants it. Bit 0x40 of the first
 * byte marks a 2-byte variable - which is exactly how the firmware works out how
 * many bytes a sample will be without knowing anything about scaling.
 */
export function addressBytes(variable: EcuVariable): Uint8Array {
    const flag = variable.size === 2 ? 0x40 : 0x00;
    return new Uint8Array([
        ((variable.address >> 16) & 0xff) | flag,
        (variable.address >> 8) & 0xff,
        variable.address & 0xff,
    ]);
}
