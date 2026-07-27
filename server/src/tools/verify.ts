// Checks the parts that have no hardware to prove them.
//
//  1. Framing against test/vectors.json, which is emitted by the FIRMWARE's own
//     proto.c (see test/vectorgen.c). If the TypeScript port drifts from the C
//     encoder, this fails - that is the whole point of generating the vectors
//     from the C rather than writing them by hand.
//  2. Scaling against values captured from the real ECU on the bench.
//  3. The generated sweep: every gauge must actually traverse its range.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DASH_SLOTS, ECU_FILE, LOGGED_VARS, SERVER_ROOT, SLOT_SOURCE } from '../config.ts';
import { addressBytes, loadEcuFile, toPhysical } from '../ecu.ts';
import { encodeFrame, ProtoDecoder, ProtoType } from '../proto.ts';
import { SampleDecoder, toDashFrame } from '../sample.ts';
import { formatDtcCode, parseDtcs } from '../dtc.ts';
import { MockControl } from '../control.ts';
import { describeSlots } from '../slots.ts';

let checks = 0;
let failures = 0;

function check(condition: boolean, what: string, detail = ''): void {
    checks++;
    if (condition) return;
    failures++;
    console.log(`  FAIL: ${what}${detail ? ` - ${detail}` : ''}`);
}

function near(actual: number, expected: number, tolerance: number): boolean {
    return Math.abs(actual - expected) <= tolerance;
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const unhex = (text: string) => new Uint8Array(Buffer.from(text, 'hex'));

// --- 1. framing, against the C encoder's own output -------------------------

function verifyFraming(): void {
    console.log('\n-- framing vs firmware proto.c vectors --');
    const vectors = JSON.parse(readFileSync(join(SERVER_ROOT, 'test/vectors.json'), 'utf8'));

    for (const vector of vectors) {
        const payload = unhex(vector.payload);
        const encoded = encodeFrame(vector.type, vector.seq, payload);
        check(hex(encoded) === vector.wire, `encode "${vector.name}" matches C`,
              `got ${hex(encoded)}, expected ${vector.wire}`);

        const decoder = new ProtoDecoder();
        const frames = decoder.push(unhex(vector.wire));
        check(frames.length === 1, `decode "${vector.name}" yields one frame`);
        if (frames.length === 1) {
            check(frames[0].type === vector.type, `decode "${vector.name}" type`);
            check(frames[0].seq === vector.seq, `decode "${vector.name}" seq`);
            check(hex(frames[0].data) === vector.payload, `decode "${vector.name}" payload`);
        }
    }

    // Corruption must be dropped, and the stream must recover afterwards.
    const good = encodeFrame(ProtoType.Sample, 1, unhex('00010203'));
    const corrupt = Uint8Array.from(good);
    corrupt[2] ^= 0x01;

    const decoder = new ProtoDecoder();
    check(decoder.push(corrupt).length === 0, 'corrupted frame rejected');
    check(decoder.stats.crcErrors === 1, 'corruption counted as a CRC error');
    check(decoder.push(good).length === 1, 'stream recovers after corruption');
}

// --- 2. scaling, against real bench readings --------------------------------

function verifyScaling(): void {
    console.log('\n-- scaling vs bench captures --');
    const ecu = loadEcuFile(ECU_FILE);

    // Captured from the bench ECU on 2026-07-26: a bare 0xB7 returned
    // 06 F7 | 00 B6 00 5E 5B | 6B for nmot, ub, wped, plsol, tmot.
    // Battery matched the bench supply and coolant matched room temperature.
    const bench: Array<[string, number, number, number, string]> = [
        // name,  raw,  expected, tolerance, note
        ['nmot',  0x00, 0,        0,    'engine stopped'],
        ['ub',    0xb6, 12.81,    0.05, 'bench supply ~12.8-12.9V'],
        ['wped',  0x00, 0,        0,    'pedal released'],
        ['plsol', 0x5e, 940,      0,    'ambient'],
        ['tmot',  0x5b, 20.25,    0.01, 'room temperature'],
    ];

    for (const [name, raw, expected, tolerance, note] of bench) {
        const variable = ecu.get(name);
        if (!variable) {
            check(false, `${name} present in .ecu`);
            continue;
        }
        const value = toPhysical(raw, variable);
        check(near(value, expected, tolerance),
              `${name}(0x${raw.toString(16)}) = ${expected}${variable.unit} (${note})`,
              `got ${value}`);
    }

    // Sample width must be derivable from the variable list alone - the property
    // that lets the firmware frame samples without knowing any scaling.
    const samples = new SampleDecoder(ecu);
    const expectedSize = LOGGED_VARS.reduce((n, name) => n + (ecu.get(name)?.size ?? 0), 0);
    check(samples.sampleSize === expectedSize,
          `sample width derived from the variable list (${expectedSize} bytes)`);

    // The 0xB7 address bytes we would send as CMD_SET_LOG_VARS, checked against
    // me7log's proven variable list ('0300F89A40F9A43809913809F6780A31781B2C384851784B12').
    // Those are known to have worked against this ECU, so matching them exactly
    // is the strongest check available on the payload without hardware.
    const knownAddressBytes: Array<[string, string]> = [
        ['nmot', '00f89a'],
        ['ub', '380991'],
        ['plsol', '3809f6'],
        ['lamsoni_w', '781b2c'],  // 0x78 = 0x40 (2 bytes) | 0x38
        ['tats_w', '784b12'],
    ];
    for (const [name, expected] of knownAddressBytes) {
        const variable = ecu.get(name);
        check(variable !== undefined && hex(addressBytes(variable)) === expected,
              `${name} address bytes are ${expected} (matches me7log)`,
              variable ? `got ${hex(addressBytes(variable))}` : 'variable missing');
    }

    // A real 8-variable sample from the bench ECU, 2026-07-26. The variable list
    // above was sent to it verbatim and it answered with exactly the 10 bytes
    // the widths predicted:
    //
    //   set-vars:38485400f89a380a3238099138099d3809f6781b2c784b12
    //   read-log -> 00 00 5B B6 00 5E 08 10 00 E8
    //
    // This is what settles the endianness of 2-byte variables with real data:
    // lambda's 08 10 read little-endian is 0x1008 -> 1.0020, which is exactly
    // what a stationary engine reports. Read big-endian it would be 0.504.
    const BENCH_VARS = ['vfzg', 'nmot', 'tmot', 'ub', 'wped', 'plsol',
                        'lamsoni_w', 'tats_w'] as const;
    const benchDecoder = new SampleDecoder(ecu, BENCH_VARS as any);
    check(benchDecoder.sampleSize === 10, 'bench capture layout is 10 bytes');

    const capture = new Uint8Array(6 + 10);
    capture.set(unhex('00005bb6005e081000e8'), 6);

    const decoded = benchDecoder.decode(capture);
    check(decoded !== null, 'bench 8-variable sample decodes');
    if (decoded) {
        const expected: Array<[string, number, number, string]> = [
            ['vfzg', 0, 0, 'stationary'],
            ['nmot', 0, 0, 'engine off'],
            ['tmot', 20.25, 0.01, 'room temperature'],
            ['ub', 12.81, 0.05, 'bench supply'],
            ['wped', 0, 0, 'pedal released'],
            ['plsol', 940, 0, 'ambient'],
            ['lamsoni_w', 1.002, 0.001, 'stoichiometric, engine off'],
            ['tats_w', 1110, 1, 'no EGT sensor fitted - open circuit reads full scale'],
        ];
        for (const [name, value, tolerance, note] of expected) {
            check(near(decoded.values[name], value, tolerance),
                  `bench sample: ${name} = ${value} (${note})`,
                  `got ${decoded.values[name]}`);
        }
    }
}

// --- 3. the generated sweep -------------------------------------------------

function verifySweep(): void {
    console.log('\n-- generated sweep --');
    const ecu = loadEcuFile(ECU_FILE);
    const samples = new SampleDecoder(ecu);
    const decoder = new ProtoDecoder();

    const bytes = new Uint8Array(readFileSync(join(SERVER_ROOT, 'data/sweep.bin')));
    const frames = decoder.push(bytes);

    check(frames.length > 0, 'sweep contains frames');
    check(decoder.stats.crcErrors === 0, 'sweep has no CRC errors');
    check(decoder.stats.shortFrames === 0, 'sweep has no short frames');

    const minimum: Record<string, number> = {};
    const maximum: Record<string, number> = {};
    let previousSeq = -1;
    let sequential = true;

    for (const frame of frames) {
        if (frame.type !== ProtoType.Sample) continue;
        const sample = samples.decode(frame.data);
        if (!sample) continue;

        if (previousSeq >= 0 && sample.seq !== previousSeq + 1) sequential = false;
        previousSeq = sample.seq;

        for (const [name, value] of Object.entries(sample.values)) {
            minimum[name] = Math.min(minimum[name] ?? value, value);
            maximum[name] = Math.max(maximum[name] ?? value, value);
        }
    }

    check(sequential, 'sweep sample sequence has no gaps');

    console.log('   channel ranges seen by the dashboard:');
    for (const name of LOGGED_VARS) {
        const unit = ecu.get(name)?.unit ?? '';
        console.log(`     ${name.padEnd(6)} ${minimum[name].toFixed(1).padStart(8)} ..` +
                    ` ${maximum[name].toFixed(1).padStart(8)} ${unit}`);
        check(maximum[name] - minimum[name] > 0, `${name} actually moves during the sweep`);
    }

    // Peaks should land where the generator aimed, proving the scaling round trip.
    check(near(maximum.nmot_w, 7000, 1), 'rpm reaches ~7000', `got ${maximum.nmot_w}`);
    check(near(maximum.vfzg, 260, 1.25), 'speed reaches ~260 km/h', `got ${maximum.vfzg}`);
    check(near(maximum.wped, 100, 0.5), 'throttle reaches ~100%', `got ${maximum.wped}`);
    check(near(maximum.tmot, 120, 0.75), 'coolant reaches ~120C', `got ${maximum.tmot}`);
    check(near(maximum.pvdkds_w, 2000, 1), 'actual boost reaches ~2000 mbar absolute',
          `got ${maximum.pvdkds_w}`);
    check(near(maximum.rl_w, 185, 1), 'engine load reaches ~185%', `got ${maximum.rl_w}`);
    check(near(minimum.wkr_0, -3, 0.75), 'cylinder 1 knock retard reaches ~3 deg',
          `got ${minimum.wkr_0}`);
    check(near(maximum.tans, 55, 0.75), 'intake air temp reaches ~55C', `got ${maximum.tans}`);
    check(near(minimum.lamsoni_w, 0.78, 0.005), 'lambda richens to ~0.78',
          `got ${minimum.lamsoni_w}`);
    check(near(maximum.tats_w, 950, 0.5), 'EGT reaches ~950C', `got ${maximum.tats_w}`);

    // And the browser-facing layout must line up with what DataClient expects.
    const last = samples.decode(frames[frames.length - 1].data);
    if (last) {
        const dash = toDashFrame(last);
        check(dash.length === DASH_SLOTS.length, 'dash frame has one float per slot');
        check(!Array.from(dash).some(Number.isNaN), 'dash frame contains no NaN');
        console.log('   final dash frame (idle):');
        DASH_SLOTS.forEach((slot, i) => {
            console.log(`     [${i}] ${slot.padEnd(10)} ${dash[i].toFixed(2)}` +
                        `   <- ${SLOT_SOURCE[slot]}`);
        });
    }
}

// --- 4. the service channel -------------------------------------------------

async function verifyService(): Promise<void> {
    console.log('\n-- service channel --');

    // A 0x18 reply body as the firmware forwards it: [count] then [hi][lo][status]
    // per code. These are the bench ECU's real faults, so the codes are the ones
    // this project has actually seen on a screen.
    const reply = unhex('06' + '011361' + '011861' + '056262' + '060024' + '068564' + '0238e1');
    const report = parseDtcs(reply);

    check(report.reported === 6, 'DTC reply reports 6 codes');
    check(!report.truncated, 'DTC reply is not truncated');
    check(report.dtcs.map((dtc) => dtc.code).join(' ') === 'P0113 P0118 P0562 P0600 P0685 P0238',
          'the bench fault codes decode to their J2012 names',
          report.dtcs.map((dtc) => dtc.code).join(' '));
    check(report.dtcs[0].description === 'Intake Air Temperature Sensor 1 Circuit High',
          'P0113 gets its description');
    check(report.dtcs[3].state.startsWith('stored, not present'),
          'status 0x24 is history, not active', report.dtcs[3].state);
    check(report.dtcs[3].symptom === 'no signal', 'status 0x24 symptom is "no signal"');
    check(report.dtcs[5].milOn && !report.dtcs[0].milOn,
          'the MIL bit (0x80) is read per code');
    check(report.dtcs[0].testComplete, 'bit 0x10 clear means the test completed');

    // The letter comes from the top two bits of the high byte, not from the
    // printed digits - getting this backwards would turn U-codes into P-codes.
    check(formatDtcCode(0x01, 0x13) === 'P0113', 'P from bits 00');
    check(formatDtcCode(0x41, 0x13) === 'C0113', 'C from bits 01');
    check(formatDtcCode(0x81, 0x13) === 'B0113', 'B from bits 10');
    check(formatDtcCode(0xc1, 0x13) === 'U0113', 'U from bits 11');

    // A short reply must not be read past its end, and must say so.
    const truncated = parseDtcs(unhex('06011361'));
    check(truncated.dtcs.length === 1 && truncated.reported === 6 && truncated.truncated,
          'a truncated DTC reply yields only the codes actually present');
    check(parseDtcs(new Uint8Array(0)).truncated, 'an empty DTC reply is reported as truncated');
    check(parseDtcs(unhex('00')).dtcs.length === 0, '"no faults stored" decodes as zero codes');

    // Replay-mode answers must be the same shape as real ones - that is the
    // whole point of routing them through the real decoder.
    const mock = new MockControl();
    const mockDtcs = await mock.run('read-dtcs', {});
    check(mockDtcs.ok && (mockDtcs.data as any).dtcs.length === 6,
          'mock read-dtcs returns the bench set');
    check((mockDtcs.data as any).mock === true, 'mock answers are tagged as mock');
    const cleared = await mock.run('clear-dtcs', {});
    check(cleared.ok, 'mock clear-dtcs succeeds');
    check(((await mock.run('read-dtcs', {})).data as any).dtcs.length === 0,
          'mock read after clear returns nothing');
    check(!(await mock.run('nonsense', {})).ok, 'an unknown operation is refused');

    // Slot metadata: one entry per Float32Array slot, in slot order.
    const ecu = loadEcuFile(ECU_FILE);
    const slots = describeSlots(ecu);
    check(slots.length === DASH_SLOTS.length, 'one slot description per dash slot');
    check(slots.every((slot, i) => slot.slot === DASH_SLOTS[i]), 'slot descriptions stay in order');
    check(slots.every((slot) => slot.source === SLOT_SOURCE[slot.slot as never]),
          'each slot names the .ecu variable it comes from');

    const decimalsOf = (slot: string) => slots.find((s) => s.slot === slot)?.decimals;
    check(decimalsOf('speed') === 0, 'speed (1.25 km/h per bit) shows no decimals',
          `got ${decimalsOf('speed')}`);
    check(decimalsOf('rpm') === 1, 'rpm (0.25 per bit) shows one decimal',
          `got ${decimalsOf('rpm')}`);
    check(decimalsOf('lambda') === 3, 'lambda shows three decimals',
          `got ${decimalsOf('lambda')}`);
}

console.log('=== pi-dash bridge verification ===');
verifyFraming();
verifyScaling();
verifySweep();
await verifyService();

console.log(
    failures === 0
        ? `\n=== ${checks} checks passed ===\n`
        : `\n=== ${failures} FAILURE(S) in ${checks} checks ===\n`,
);
process.exit(failures === 0 ? 0 : 1);
