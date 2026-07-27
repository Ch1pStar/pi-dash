// Generates data/sweep.bin: a synthetic capture that walks every gauge through
// its full range and back, then settles at plausible idle values.
//
// It is written in the real wire format - COBS+CRC frames carrying SAMPLE
// payloads of raw ECU bytes - so replaying it exercises the same decode path the
// Pico feeds, not a shortcut. Values come from inverting the .ecu scaling, so
// what the dashboard shows is what the arithmetic says it should.

import { writeFileSync } from 'node:fs';
import { DEFAULT_REPLAY, ECU_FILE, LOGGED_VARS } from '../config.ts';
import { addressBytes, loadEcuFile, toRaw } from '../ecu.ts';
import { encodeFrame, ProtoType } from '../proto.ts';

// 20 samples/s is both what the bench measured and what dash_log.cfg specifies.
const INTERVAL_MS = 50;
const SWEEP_UP_MS = 3000;
const SWEEP_DOWN_MS = 3000;
const SETTLE_MS = 2000;
const TOTAL_MS = SWEEP_UP_MS + SWEEP_DOWN_MS + SETTLE_MS;

/** Full-scale and resting values per variable, in physical units. */
const RANGE: Record<string, { peak: number; idle: number }> = {
    vfzg:      { peak: 260,  idle: 0 },      // km/h
    nmot:      { peak: 7000, idle: 850 },    // rpm
    tmot:      { peak: 120,  idle: 88 },     // deg C
    ub:        { peak: 14.4, idle: 13.8 },   // volts
    wped:      { peak: 100,  idle: 0 },      // % pedal
    plsol:     { peak: 2000, idle: 1000 },   // mbar
    // Lambda runs the other way: idle is stoichiometric, full load is rich.
    // Sweeping down to 0.78 is what a 1.8T actually does under boost.
    lamsoni_w: { peak: 0.78, idle: 1.00 },   // lambda
    tats_w:    { peak: 950,  idle: 350 },    // deg C exhaust
    nmot_w:    { peak: 7000, idle: 850 },    // rpm, fine resolution
    rl_w:      { peak: 185,  idle: 15 },     // % charge
    pvdkds_w:  { peak: 2000, idle: 1000 },   // mbar absolute, ~1 bar boost
    pu_w:      { peak: 985,  idle: 1005 },   // mbar ambient, barely moves in reality
    tans:      { peak: 55,   idle: 25 },     // deg C intake, heat soak under load
    zwout:     { peak: 8,    idle: 14 },     // deg advance, pulled under load
    // Knock retard is stored with a negative factor, so a physical value of
    // -3 degrees is 3 degrees of retard. Peak load pulls a little timing.
    wkr_0:     { peak: -3.0, idle: 0 },
    wkr_1:     { peak: -1.5, idle: 0 },
    wkr_2:     { peak: -2.25, idle: 0 },
    wkr_3:     { peak: -0.75, idle: 0 },
    te_w:      { peak: 14,   idle: 3 },      // ms injection
    ldtvm:     { peak: 85,   idle: 5 },      // % wastegate duty
    mshfm_w:   { peak: 210,  idle: 4 },      // g/s air
    perffilt_w: { peak: 64,  idle: 60 },     // % ECU CPU, as measured
};

function sweepFraction(elapsedMs: number): number {
    if (elapsedMs < SWEEP_UP_MS) {
        return elapsedMs / SWEEP_UP_MS;
    }
    if (elapsedMs < SWEEP_UP_MS + SWEEP_DOWN_MS) {
        return 1 - (elapsedMs - SWEEP_UP_MS) / SWEEP_DOWN_MS;
    }
    return 0;
}

function main() {
    const ecu = loadEcuFile(ECU_FILE);
    const layout = LOGGED_VARS.map((name) => {
        const variable = ecu.get(name);
        if (!variable) throw new Error(`variable "${name}" missing from ${ECU_FILE}`);
        return variable;
    });

    const chunks: Uint8Array[] = [];
    let seq = 0;

    for (let t = 0; t < TOTAL_MS; t += INTERVAL_MS) {
        const settling = t >= SWEEP_UP_MS + SWEEP_DOWN_MS;
        const fraction = sweepFraction(t);

        const raw = layout.map((variable) => {
            const range = RANGE[variable.name];
            const physical = settling
                ? range.idle
                : range.idle + (range.peak - range.idle) * fraction;
            return toRaw(physical, variable);
        });

        // Packed in variable-list order, 2-byte values little-endian - the
        // layout the ECU handler produces.
        const values: number[] = [];
        layout.forEach((variable, i) => {
            if (variable.size === 2) {
                values.push(raw[i] & 0xff, (raw[i] >> 8) & 0xff);
            } else {
                values.push(raw[i] & 0xff);
            }
        });

        const payload = new Uint8Array(6 + values.length);
        const view = new DataView(payload.buffer);
        view.setUint16(0, seq & 0xffff, false);
        view.setUint32(2, t, false);
        payload.set(values, 6);

        chunks.push(encodeFrame(ProtoType.Sample, seq & 0xff, payload));
        seq++;
    }

    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }

    writeFileSync(DEFAULT_REPLAY, out);

    console.log(`wrote ${DEFAULT_REPLAY}`);
    console.log(`  ${seq} samples over ${TOTAL_MS / 1000}s at ${1000 / INTERVAL_MS}Hz`);
    console.log(`  ${out.length} bytes, ${layout.reduce((n, v) => n + v.size, 0)}-byte samples`);
    console.log('  variables:');
    for (const variable of layout) {
        const range = RANGE[variable.name];
        console.log(
            `    ${variable.name.padEnd(6)} ${variable.size}B  ` +
            `${range.idle} -> ${range.peak} ${variable.unit}` +
            `   (0xB7 address bytes ${Buffer.from(addressBytes(variable)).toString('hex')})`,
        );
    }
}

main();
