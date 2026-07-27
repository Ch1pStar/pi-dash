// Fault codes out of a KWP2000 ReadDTCByStatus (0x18) reply.
//
// The firmware decodes these too (k_line_kwp/src/kline/kwp2000.c) but only to
// its own USB console: what reaches this bridge is a PROTO_RESPONSE carrying the
// raw payload, so the decoding has to exist on this side as well if the service
// screen is to show anything but hex. The tables below are a port of that C -
// nothing enforces the two stay in step, so when a code is confirmed against
// this ECU, add it in both places.
//
// Payload layout, after the response service id the firmware has already
// stripped: [count] then 3 bytes per DTC - [high][low][status].

export interface Dtc {
    /** SAE J2012 form, e.g. "P0113". */
    code: string;
    /** The raw 16-bit value the ECU sent, which is what the tables key on. */
    raw: number;
    status: number;
    /** null means "no entry in the table", never an invented description. */
    description: string | null;
    /** J2012's second digit, used when there is no exact description. */
    subsystem: string;
    state: string;
    symptom: string;
    testComplete: boolean;
    milOn: boolean;
}

export interface DtcReport {
    dtcs: Dtc[];
    /** What the ECU said it was sending. */
    reported: number;
    /** True when the reply was too short for `reported` codes. */
    truncated: boolean;
}

// ME7.5 sends DTCs in standard SAE J2012 form, so the raw 16-bit value maps
// straight onto the printed code: 0x0562 -> P0562. Only SAE-defined powertrain
// codes are listed. P1xxx and up are manufacturer specific and deliberately
// absent - add them as they get confirmed against this ECU.
const DESCRIPTIONS = new Map<number, string>([
    // Fuel and air metering
    [0x0100, 'Mass or Volume Air Flow Circuit'],
    [0x0101, 'Mass or Volume Air Flow Circuit Range/Performance'],
    [0x0102, 'Mass or Volume Air Flow Circuit Low Input'],
    [0x0103, 'Mass or Volume Air Flow Circuit High Input'],
    [0x0105, 'Manifold Absolute Pressure / Barometric Pressure Circuit'],
    [0x0106, 'MAP / Baro Pressure Circuit Range/Performance'],
    [0x0107, 'MAP / Baro Pressure Circuit Low Input'],
    [0x0108, 'MAP / Baro Pressure Circuit High Input'],
    [0x0110, 'Intake Air Temperature Sensor 1 Circuit'],
    [0x0111, 'Intake Air Temperature Sensor 1 Circuit Range/Performance'],
    [0x0112, 'Intake Air Temperature Sensor 1 Circuit Low'],
    [0x0113, 'Intake Air Temperature Sensor 1 Circuit High'],
    [0x0115, 'Engine Coolant Temperature Circuit'],
    [0x0116, 'Engine Coolant Temperature Circuit Range/Performance'],
    [0x0117, 'Engine Coolant Temperature Circuit Low'],
    [0x0118, 'Engine Coolant Temperature Circuit High'],
    [0x0120, 'Throttle / Pedal Position Sensor A Circuit'],
    [0x0121, 'Throttle / Pedal Position Sensor A Circuit Range/Performance'],
    [0x0122, 'Throttle / Pedal Position Sensor A Circuit Low'],
    [0x0123, 'Throttle / Pedal Position Sensor A Circuit High'],
    [0x0125, 'Insufficient Coolant Temperature for Closed Loop Fuel Control'],
    [0x0130, 'O2 Sensor Circuit (Bank 1 Sensor 1)'],
    [0x0131, 'O2 Sensor Circuit Low Voltage (Bank 1 Sensor 1)'],
    [0x0132, 'O2 Sensor Circuit High Voltage (Bank 1 Sensor 1)'],
    [0x0133, 'O2 Sensor Circuit Slow Response (Bank 1 Sensor 1)'],
    [0x0134, 'O2 Sensor Circuit No Activity Detected (Bank 1 Sensor 1)'],
    [0x0135, 'O2 Sensor Heater Circuit (Bank 1 Sensor 1)'],
    [0x0136, 'O2 Sensor Circuit (Bank 1 Sensor 2)'],
    [0x0140, 'O2 Sensor Circuit No Activity Detected (Bank 1 Sensor 2)'],
    [0x0141, 'O2 Sensor Heater Circuit (Bank 1 Sensor 2)'],
    [0x0170, 'Fuel Trim (Bank 1)'],
    [0x0171, 'System Too Lean (Bank 1)'],
    [0x0172, 'System Too Rich (Bank 1)'],

    // Injector / boost
    [0x0201, 'Injector Circuit - Cylinder 1'],
    [0x0202, 'Injector Circuit - Cylinder 2'],
    [0x0203, 'Injector Circuit - Cylinder 3'],
    [0x0204, 'Injector Circuit - Cylinder 4'],
    [0x0234, 'Turbocharger / Supercharger Overboost Condition'],
    [0x0235, 'Turbocharger / Supercharger Boost Sensor A Circuit'],
    [0x0236, 'Turbocharger / Supercharger Boost Sensor A Circuit Range/Performance'],
    [0x0237, 'Turbocharger / Supercharger Boost Sensor A Circuit Low'],
    [0x0238, 'Turbocharger / Supercharger Boost Sensor A Circuit High'],
    [0x0243, 'Turbocharger / Supercharger Wastegate Solenoid A'],

    // Ignition / misfire
    [0x0300, 'Random / Multiple Cylinder Misfire Detected'],
    [0x0301, 'Cylinder 1 Misfire Detected'],
    [0x0302, 'Cylinder 2 Misfire Detected'],
    [0x0303, 'Cylinder 3 Misfire Detected'],
    [0x0304, 'Cylinder 4 Misfire Detected'],
    [0x0321, 'Ignition / Distributor Engine Speed Input Circuit Range/Performance'],
    [0x0325, 'Knock Sensor 1 Circuit (Bank 1)'],
    [0x0327, 'Knock Sensor 1 Circuit Low (Bank 1)'],
    [0x0328, 'Knock Sensor 1 Circuit High (Bank 1)'],
    [0x0335, 'Crankshaft Position Sensor A Circuit'],
    [0x0336, 'Crankshaft Position Sensor A Circuit Range/Performance'],
    [0x0340, 'Camshaft Position Sensor A Circuit'],
    [0x0341, 'Camshaft Position Sensor A Circuit Range/Performance'],

    // Emissions
    [0x0420, 'Catalyst System Efficiency Below Threshold (Bank 1)'],
    [0x0440, 'Evaporative Emission System'],
    [0x0441, 'Evaporative Emission System Incorrect Purge Flow'],
    [0x0442, 'Evaporative Emission System Leak Detected (small leak)'],
    [0x0444, 'Evaporative Emission System Purge Control Valve Circuit Open'],
    [0x0445, 'Evaporative Emission System Purge Control Valve Circuit Shorted'],

    // Speed / idle / auxiliary inputs
    [0x0500, 'Vehicle Speed Sensor A'],
    [0x0501, 'Vehicle Speed Sensor A Range/Performance'],
    [0x0505, 'Idle Air Control System'],
    [0x0506, 'Idle Air Control System RPM Lower Than Expected'],
    [0x0507, 'Idle Air Control System RPM Higher Than Expected'],
    [0x0560, 'System Voltage'],
    [0x0562, 'System Voltage Low'],
    [0x0563, 'System Voltage High'],

    // ECU internal / communication
    [0x0600, 'Serial Communication Link'],
    [0x0601, 'Internal Control Module Memory Check Sum Error'],
    [0x0603, 'Internal Control Module Keep Alive Memory (KAM) Error'],
    [0x0604, 'Internal Control Module Random Access Memory (RAM) Error'],
    [0x0605, 'Internal Control Module Read Only Memory (ROM) Error'],
    [0x0685, 'ECM / PCM Power Relay Control Circuit Open'],
]);

/** The letter comes from the top two bits, the digits from the rest. */
export function formatDtcCode(high: number, low: number): string {
    const letter = ['P', 'C', 'B', 'U'][(high >> 6) & 0x03];
    const digits = (high & 0x3f).toString(16).toUpperCase().padStart(2, '0');
    return `${letter}${digits}${low.toString(16).toUpperCase().padStart(2, '0')}`;
}

function symptomOf(status: number): string {
    switch (status & 0x0f) {
        case 0x00: return 'no symptom';
        case 0x01: return 'above max threshold';
        case 0x02: return 'below min threshold';
        case 0x04: return 'no signal';
        case 0x08: return 'invalid signal';
        default: return 'unknown symptom';
    }
}

function stateOf(status: number): string {
    switch (status & 0x60) {
        case 0x00: return 'not detected/stored';
        case 0x20: return 'stored, not present (history)';
        case 0x40: return 'maturing';
        default: return 'ACTIVE (present + stored)';
    }
}

// No exact match - J2012 still tells us the subsystem from the second digit,
// which beats printing nothing at all.
function subsystemOf(raw: number): string {
    if (((raw >> 14) & 0x03) !== 0) return 'non-powertrain (chassis / body / network)';

    switch ((raw >> 8) & 0x0f) {
        case 0x0: return 'fuel and air metering, auxiliary emission controls';
        case 0x1: return 'fuel and air metering';
        case 0x2: return 'fuel and air metering (injector circuit)';
        case 0x3: return 'ignition system or misfire';
        case 0x4: return 'auxiliary emission controls';
        case 0x5: return 'vehicle speed control, idle control, auxiliary inputs';
        case 0x6: return 'computer output circuit / internal ECU';
        case 0x7:
        case 0x8:
        case 0x9: return 'transmission';
        default: return 'unknown subsystem';
    }
}

export function describeDtc(high: number, low: number, status: number): Dtc {
    const raw = (high << 8) | low;
    return {
        code: formatDtcCode(high, low),
        raw,
        status,
        description: DESCRIPTIONS.get(raw) ?? null,
        subsystem: subsystemOf(raw),
        state: stateOf(status),
        symptom: symptomOf(status),
        // Bit 0x10 set means the test has *not* completed this drive cycle.
        testComplete: (status & 0x10) === 0,
        milOn: (status & 0x80) !== 0,
    };
}

/**
 * Decode a 0x18 reply body. The count is not trusted blindly: a truncated reply
 * would otherwise be read past its end, and saying so is more useful than
 * inventing codes out of whatever followed.
 */
export function parseDtcs(data: Uint8Array): DtcReport {
    if (data.length < 1) return { dtcs: [], reported: 0, truncated: true };

    const reported = data[0];
    const available = Math.floor((data.length - 1) / 3);
    const count = Math.min(reported, available);

    const dtcs: Dtc[] = [];
    for (let i = 0; i < count; i++) {
        const offset = 1 + i * 3;
        dtcs.push(describeDtc(data[offset], data[offset + 1], data[offset + 2]));
    }

    return { dtcs, reported, truncated: count !== reported };
}
