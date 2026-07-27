// Consumes the bridge's WebSocket the same way the browser does, so the whole
// path can be checked without opening a dashboard.
//
//   node src/tools/probe.ts [seconds]
//
// Mirrors DataClient.ts: binary frames, read as a Float32Array indexed by slot.

import { DASH_SLOTS, PORT, SLOT_SOURCE } from '../config.ts';

const seconds = Number(process.argv[2] ?? 5);
const socket = new WebSocket(`ws://localhost:${PORT}`);
socket.binaryType = 'arraybuffer';

const minimum = new Array(DASH_SLOTS.length).fill(Number.POSITIVE_INFINITY);
const maximum = new Array(DASH_SLOTS.length).fill(Number.NEGATIVE_INFINITY);
let received = 0;
let firstAt = 0;

socket.onopen = () => console.log(`connected to ws://localhost:${PORT}`);
socket.onerror = () => console.error('connection failed - is the bridge running?');

socket.onmessage = (event) => {
    const values = new Float32Array(event.data as ArrayBuffer);
    if (received === 0) {
        firstAt = Date.now();
        console.log(`first frame: ${values.length} floats\n`);
    }
    received++;

    values.forEach((value, i) => {
        minimum[i] = Math.min(minimum[i], value);
        maximum[i] = Math.max(maximum[i], value);
    });

    if (received % 20 === 0) {
        const shown = DASH_SLOTS.map((slot, i) => `${slot}=${values[i].toFixed(1)}`).join('  ');
        console.log(`  #${String(received).padStart(4)} ${shown}`);
    }
};

setTimeout(() => {
    const elapsed = (Date.now() - firstAt) / 1000;
    console.log(`\n${received} frames in ${elapsed.toFixed(1)}s ` +
                `(${(received / elapsed).toFixed(1)}/s)\n`);
    console.log('range per dash slot:');
    DASH_SLOTS.forEach((slot, i) => {
        console.log(`  [${i}] ${slot.padEnd(10)} ${minimum[i].toFixed(1).padStart(8)} ..` +
                    ` ${maximum[i].toFixed(1).padStart(8)}   <- ${SLOT_SOURCE[slot]}`);
    });
    socket.close();
    process.exit(received > 0 ? 0 : 1);
}, seconds * 1000);
