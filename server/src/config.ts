import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = join(here, '..');

/**
 * ECU characteristics file, vendored into this project so it does not depend on
 * a sibling checkout being present. Original source: me7log/ecu_files/.
 */
export const ECU_FILE =
    process.env.ECU_FILE ?? join(SERVER_ROOT, 'ecu/8N0906018BP 0002.ecu');

/** DataClient.ts connects here, so the port is not ours to choose. */
export const PORT = Number(process.env.PORT ?? 8113);

/** Built dashboard, served from the same port for convenience. */
export const DIST_DIR = join(SERVER_ROOT, '../dist');

export const DEFAULT_REPLAY = join(SERVER_ROOT, 'data/sweep.bin');

export const SERIAL_BAUD = Number(process.env.SERIAL_BAUD ?? 921600);

// What the Pico is told to log, in order. The sample payload packs values in
// exactly this order, so this list is also the layout of every sample.
//
// Sizes matter: at 10400 baud each byte costs sample rate, so 1-byte variables
// are preferred unless the resolution genuinely matters. Watch the budget in
// CLAUDE.md before adding more.
export const LOGGED_VARS = [
    'vfzg',       // vehicle speed                          1B  1.25 km/h/bit
    'nmot_w',     // engine speed, fine resolution          2B  0.25 rpm/bit
    'tmot',       // coolant temperature                    1B
    'ub',         // battery voltage                        1B
    'wped',       // accelerator pedal                      1B
    'rl_w',       // relative charge / engine load          2B
    'pvdkds_w',   // boost pressure, ACTUAL, absolute       2B
    'plsol',      // boost pressure, desired                1B
    'pu_w',       // ambient pressure, for gauge boost      2B
    'lamsoni_w',  // lambda, measured                       2B
    'tats_w',     // exhaust gas temperature, sensor        2B
    'tans',       // intake air temperature                 1B
    'zwout',      // ignition timing, overall               1B  signed
    'wkr_0',      // knock retard cylinder 1                1B  negative factor
    'wkr_1',      // knock retard cylinder 4                1B
    'wkr_2',      // knock retard cylinder 2                1B
    'wkr_3',      // knock retard cylinder 3                1B
    'te_w',       // effective injection time               2B
    'ldtvm',      // wastegate duty cycle                   1B
    'mshfm_w',    // mass air flow                          2B
    // The ECU's own filtered CPU utilisation. Cheap (2B) and worth having
    // permanently: it is the live answer to "is the logging hurting the ECU".
    'perffilt_w', // ECU CPU load                           2B
] as const;
/**
 * Extra channels the health check screen needs, logged only while it is open.
 *
 * They are worth having and not worth paying for permanently: 19 more bytes per
 * sample is a real cost to the dashboard's rate, and none of them mean anything
 * to a gauge. Logging them on demand loses nothing, because **every one of these
 * is ECU-side state rather than something we integrate ourselves** - the misfire
 * counters and the mixture adaptation carry on accumulating in the ECU whether
 * anyone is watching or not. Opening the screen reads them; it does not start
 * them.
 *
 * `LOGGED_VARS` + these is 31 of the firmware's 32-variable ceiling
 * (ME7_MAX_LOG_VARS), so this list is close to full. Adding another means
 * removing one.
 */
export const HEALTH_VARS = [
    'fra_w',      // multiplicative mixture adaptation       2B  the fuel-trim number
    'fzabg_w_0',  // misfire count, cylinder 1               2B
    'fzabg_w_1',  // misfire count, cylinder 4               2B
    'fzabg_w_2',  // misfire count, cylinder 2               2B
    'fzabg_w_3',  // misfire count, cylinder 3               2B
    'dynlsu_w',   // O2 sensor dynamic factor                2B  the ECU's own lazy-sensor measure
    'msdk_w',     // airflow from the throttle model         2B  second opinion against mshfm_w
    'dmllri_w',   // idle controller integrator              2B
    'ushk',       // post-cat O2 sensor voltage              1B
    'lamsbg_w',   // lambda setpoint                         2B  closed loop needs the target too
] as const;

/** Everything decodable: the dash set first, so slot indices never move. */
export const ALL_VARS = [...LOGGED_VARS, ...HEALTH_VARS] as const;

export type LoggedVar = (typeof ALL_VARS)[number];

// Float32Array layout the browser expects, one entry per logged variable. Must
// match the `ecuVarsConfig` array passed to DataClient in src/App.ts.
// Kept 1:1 with LOGGED_VARS so there is nothing to get out of step. Derived
// readings (gauge boost, worst-cylinder knock, AFR) are computed in the
// frontend, keeping the wire raw and fuel/units decisions at the display.
export const DASH_SLOTS = [
    'speed',
    'rpm',
    'waterTemp',
    'voltage',
    'throttle',
    'load',
    'boostAbs',
    'boostTarget',
    'baro',
    'lambda',
    'egt',
    'iat',
    'timing',
    'knock1',
    'knock4',
    'knock2',
    'knock3',
    'injTime',
    'wastegate',
    'maf',
    'cpuLoad',
    // Health-screen channels. They sit after the dash's own, so every index
    // above stays put and a client that only reads the first 21 is unaffected.
    // They carry -1 whenever the health set is not being logged, which is the
    // "no data" value DataClient already understands - so the frame is always
    // the same length and nothing has to be renegotiated when the set changes.
    'fuelTrim',
    'misfire1',
    'misfire4',
    'misfire2',
    'misfire3',
    'o2Dynamics',
    'mafModel',
    'idleIntegrator',
    'o2PostCat',
    'lambdaTarget',
] as const;
export type DashSlot = (typeof DASH_SLOTS)[number];

export const SLOT_SOURCE: Record<DashSlot, LoggedVar> = {
    speed: 'vfzg',
    rpm: 'nmot_w',
    waterTemp: 'tmot',
    voltage: 'ub',
    throttle: 'wped',
    load: 'rl_w',
    boostAbs: 'pvdkds_w',
    boostTarget: 'plsol',
    baro: 'pu_w',
    lambda: 'lamsoni_w',
    egt: 'tats_w',
    iat: 'tans',
    timing: 'zwout',
    knock1: 'wkr_0',
    knock4: 'wkr_1',
    knock2: 'wkr_2',
    knock3: 'wkr_3',
    injTime: 'te_w',
    wastegate: 'ldtvm',
    maf: 'mshfm_w',
    cpuLoad: 'perffilt_w',

    fuelTrim: 'fra_w',
    misfire1: 'fzabg_w_0',
    misfire4: 'fzabg_w_1',
    misfire2: 'fzabg_w_2',
    misfire3: 'fzabg_w_3',
    o2Dynamics: 'dynlsu_w',
    mafModel: 'msdk_w',
    idleIntegrator: 'dmllri_w',
    o2PostCat: 'ushk',
    lambdaTarget: 'lamsbg_w',
};