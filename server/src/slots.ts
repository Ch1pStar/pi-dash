// What each Float32Array slot *is*, for the service screen.
//
// The dashboard reads the sample stream by index and has always known the order;
// what it has never had is the names, units and precision, because those live in
// the .ecu file and the browser does not have one. The bridge sends this table
// once, in its hello.

import { DASH_SLOTS, SLOT_SOURCE } from './config.ts';
import type { EcuVariable, EcuVariables } from './ecu.ts';

export interface SlotInfo {
    slot: string;
    source: string;
    label: string;
    unit: string;
    comment: string;
    size: number;
    decimals: number;
}

/**
 * How many decimals a channel deserves, from its own scaling factor.
 *
 * A 1.25 km/h/bit channel has nothing to say past the first decimal, and lambda
 * at 7.6e-5/bit has three worth showing. Deriving it beats a per-channel table
 * that would go stale the moment the logged list changes.
 */
export function decimalsFor(variable: EcuVariable): number {
    if (variable.inverse) return 2;
    const step = Math.abs(variable.a);
    if (step >= 1) return 0;
    if (step >= 0.1) return 1;
    if (step >= 0.01) return 2;
    return 3;
}

export function describeSlots(ecu: EcuVariables): SlotInfo[] {
    return DASH_SLOTS.map((slot) => {
        const variable = ecu.get(SLOT_SOURCE[slot]);
        if (!variable) throw new Error(`slot "${slot}" has no .ecu variable`);
        return {
            slot,
            source: variable.name,
            label: variable.alias || variable.name,
            unit: variable.unit,
            comment: variable.comment,
            size: variable.size,
            decimals: decimalsFor(variable),
        };
    });
}
