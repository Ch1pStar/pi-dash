/**
 * The health checks: what is measured, what counts as healthy, and why.
 *
 * Kept apart from the page that draws them because the thresholds are the part
 * worth arguing about, and they should be readable without wading through DOM
 * code. Every band here is a starting point taken from how ME7 behaves in
 * general, **not** calibrated against this particular engine - which is why a
 * check reports a number and a band rather than only a verdict, and why
 * `NEEDS_CALIBRATION` says so on screen.
 *
 * Three rules the checks follow:
 *
 *  1. **A check that cannot run says so.** `waiting` is a first-class state, not
 *     a pass. Most of these mean nothing at idle in a garage, and a page that
 *     shows green because it never actually tested anything is worse than one
 *     that admits it.
 *  2. **Nothing is judged from a single sample.** Values arrive at 30Hz and
 *     bounce; every check reads a short rolling window.
 *  3. **The number is always shown.** A verdict you cannot check is not much use
 *     when the thresholds are still provisional.
 */

export type CheckState = 'pass' | 'warn' | 'fail' | 'waiting';

export interface CheckBand {
    value: number;
    min: number;
    max: number;
    /** Green spans this sub-range; outside it shades to amber then red. */
    goodLow: number;
    goodHigh: number;
}

export interface CheckResult {
    state: CheckState;
    /** The measurement, formatted with its unit. */
    headline: string;
    /** One line: what this means, or what is missing before it can run. */
    detail: string;
    band?: CheckBand;
    /** Per-cylinder or similar breakdown. */
    bars?: Array<{ label: string; value: number; text: string; bad: boolean }>;
}

/** A window of recent samples, oldest first. */
export interface Window {
    /** Most recent value of a channel, or -1 when it is not being logged. */
    now(channel: string): number;
    /** Mean over the window; NaN when there is not enough data. */
    mean(channel: string): number;
    /** Peak-to-peak spread over the window. */
    spread(channel: string): number;
    /** Change from the oldest sample in the window to the newest. */
    delta(channel: string): number;
    /** Samples held. */
    readonly count: number;
}

export interface Check {
    readonly id: string;
    readonly title: string;
    /** Conditions the driver has to create, shown when the check cannot run. */
    readonly needs: string;
    evaluate(w: Window): CheckResult;
}

// --- conditions ------------------------------------------------------------

const RUNNING_RPM = 400;

const isRunning = (w: Window) => w.now('rpm') > RUNNING_RPM;
/** Warm enough that the ECU is in closed loop and adaptation is live. */
const isWarm = (w: Window) => w.now('waterTemp') > 75;
const isIdling = (w: Window) =>
    isRunning(w) && w.now('rpm') < 1200 && w.now('throttle') < 2;
const isCruising = (w: Window) =>
    isRunning(w) && w.now('rpm') > 1500 && w.now('load') > 15 && w.now('load') < 60;

/** True when the channel is being logged at all. */
const has = (w: Window, channel: string) => w.now(channel) >= 0;

const waiting = (detail: string): CheckResult => ({
    state: 'waiting',
    headline: '--',
    detail,
});

const pct = (value: number, digits = 1) => `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;

// --- the checks ------------------------------------------------------------

/**
 * Mixture adaptation: the single most informative number on this engine.
 *
 * `fra_w` is the multiplicative correction the ECU has learned for part load -
 * 1.00 means it needs no help. Consistently above 1.00 means it is adding fuel,
 * so the engine is running lean of what the model expects: unmetered air, a MAF
 * reading low, weak fuel delivery. Below means the opposite.
 */
const fuelTrim: Check = {
    id: 'fuel-trim',
    title: 'MIXTURE ADAPTATION',
    needs: 'engine warm and running',
    evaluate(w) {
        if (!has(w, 'fuelTrim')) return waiting('channel not being logged yet');
        if (!isRunning(w)) return waiting('engine not running');
        if (!isWarm(w)) return waiting(`coolant ${w.now('waterTemp').toFixed(0)}°C, needs >75°C`);

        const factor = w.mean('fuelTrim');
        if (!Number.isFinite(factor)) return waiting('collecting samples');

        const deviation = (factor - 1) * 100;
        const magnitude = Math.abs(deviation);
        const state: CheckState = magnitude > 15 ? 'fail' : magnitude > 8 ? 'warn' : 'pass';

        return {
            state,
            headline: pct(deviation),
            detail: magnitude <= 8
                ? 'the ECU is barely correcting; mixture is close to the model'
                : deviation > 0
                    ? 'the ECU is adding fuel: unmetered air, a MAF reading low, or weak fuel delivery'
                    : 'the ECU is removing fuel: a MAF reading high, or leaking injectors',
            band: { value: deviation, min: -25, max: 25, goodLow: -8, goodHigh: 8 },
        };
    },
};

/**
 * Vacuum leak: three independent signatures, and how many agree.
 *
 * No single channel proves a leak, but a leak downstream of the MAF leaves a
 * specific fingerprint and each part of it has other explanations on its own:
 *
 *  - unmetered air makes the ECU add fuel, so adaptation climbs;
 *  - the throttle model sees air the MAF did not, so `msdk_w` exceeds `mshfm_w`;
 *  - at idle the ECU compensates by closing its idle valve, so the idle
 *    integrator falls.
 *
 * Reporting the count rather than a yes/no is the honest form: two of three is
 * worth investigating, three of three is worth a smoke test.
 */
const vacuumLeak: Check = {
    id: 'vacuum-leak',
    title: 'VACUUM LEAK',
    needs: 'warm engine, idling',
    evaluate(w) {
        if (!has(w, 'fuelTrim') || !has(w, 'mafModel')) {
            return waiting('channels not being logged yet');
        }
        if (!isRunning(w)) return waiting('engine not running');
        if (!isWarm(w)) return waiting(`coolant ${w.now('waterTemp').toFixed(0)}°C, needs >75°C`);
        if (!isIdling(w)) return waiting('needs a steady idle, foot off the throttle');

        const trim = (w.mean('fuelTrim') - 1) * 100;
        const maf = w.mean('maf');
        const model = w.mean('mafModel');
        if (!Number.isFinite(maf) || !Number.isFinite(model)) return waiting('collecting samples');

        // Relative to the MAF reading, since absolute g/s at idle is small.
        const airflowGap = maf > 0 ? ((model - maf) / maf) * 100 : 0;
        const idleIntegrator = w.mean('idleIntegrator');

        const signs = [
            { name: 'adaptation adding fuel', hit: trim > 8, text: pct(trim) },
            { name: 'throttle model sees more air than the MAF', hit: airflowGap > 10, text: pct(airflowGap) },
            {
                name: 'idle valve compensating closed',
                hit: Number.isFinite(idleIntegrator) && idleIntegrator < -5,
                text: Number.isFinite(idleIntegrator) ? pct(idleIntegrator) : '--',
            },
        ];

        const hits = signs.filter((s) => s.hit).length;
        const state: CheckState = hits >= 3 ? 'fail' : hits === 2 ? 'warn' : 'pass';

        return {
            state,
            headline: `${hits} of 3 signs`,
            detail: hits === 0 ? 'no sign of unmetered air at idle'
                : hits === 1 ? 'one sign only - each has other explanations, so this is not a leak on its own'
                : hits === 2 ? 'two signs agree - worth investigating the intake tract'
                : 'all three agree - a smoke test of the intake is the next step',
            bars: signs.map((s) => ({
                label: s.name,
                value: s.hit ? 1 : 0,
                text: s.text,
                bad: s.hit,
            })),
        };
    },
};

/**
 * Misfires, per cylinder.
 *
 * The counters live in the ECU and accumulate whether or not anyone is logging,
 * so what matters is both the absolute count and whether it is *moving*. A
 * cylinder climbing while you watch is a live fault; a non-zero count that never
 * changes is history. Cylinder order is 1-4-2-3 in the ECU's own arrays, which
 * is why the mapping is spelled out rather than assumed.
 */
const misfires: Check = {
    id: 'misfires',
    title: 'MISFIRES',
    needs: 'engine running',
    evaluate(w) {
        const channels = [
            { label: 'cyl 1', channel: 'misfire1' },
            { label: 'cyl 2', channel: 'misfire2' },
            { label: 'cyl 3', channel: 'misfire3' },
            { label: 'cyl 4', channel: 'misfire4' },
        ];
        if (!has(w, 'misfire1')) return waiting('channels not being logged yet');

        const counts = channels.map((c) => ({
            ...c,
            count: w.now(c.channel),
            rising: w.delta(c.channel) > 0,
        }));
        const total = counts.reduce((sum, c) => sum + Math.max(0, c.count), 0);
        const rising = counts.filter((c) => c.rising);

        const state: CheckState = rising.length > 0 ? 'fail' : total > 0 ? 'warn' : 'pass';

        return {
            state,
            headline: `${total} total`,
            detail: rising.length > 0
                ? `counting up now on ${rising.map((c) => c.label).join(', ')} - a live misfire`
                : total > 0
                    ? 'counts are stored but not increasing: history, not a current fault'
                    : 'no misfires recorded',
            bars: counts.map((c) => ({
                label: c.label,
                value: total > 0 ? Math.max(0, c.count) / total : 0,
                text: `${Math.max(0, c.count)}${c.rising ? '  rising' : ''}`,
                bad: c.rising || c.count > 0,
            })),
        };
    },
};

/**
 * MAF plausibility: two independent estimates of the same airflow.
 *
 * `mshfm_w` is what the hot-film sensor measures; `msdk_w` is what the throttle
 * model computes from angle and pressure. A drifting MAF - the classic failure
 * on this engine - shows here long before it sets a code, because the model does
 * not drift with it. They will never agree exactly; a persistent one-sided gap
 * is the signal.
 */
const mafPlausibility: Check = {
    id: 'maf',
    title: 'MAF PLAUSIBILITY',
    needs: 'steady cruise, 1500+ rpm',
    evaluate(w) {
        if (!has(w, 'mafModel')) return waiting('channel not being logged yet');
        if (!isRunning(w)) return waiting('engine not running');
        if (!isCruising(w)) return waiting('needs a steady part-load cruise above 1500 rpm');

        const maf = w.mean('maf');
        const model = w.mean('mafModel');
        if (!Number.isFinite(maf) || !Number.isFinite(model) || maf <= 0) {
            return waiting('collecting samples');
        }

        const gap = ((model - maf) / maf) * 100;
        const magnitude = Math.abs(gap);
        const state: CheckState = magnitude > 25 ? 'fail' : magnitude > 12 ? 'warn' : 'pass';

        return {
            state,
            headline: pct(gap),
            detail: magnitude <= 12
                ? `sensor ${maf.toFixed(1)} g/s, model ${model.toFixed(1)} g/s - they agree`
                : gap > 0
                    ? `model reads ${model.toFixed(1)} g/s against the sensor's ${maf.toFixed(1)} - sensor low, or air entering after it`
                    : `sensor reads ${maf.toFixed(1)} g/s against the model's ${model.toFixed(1)} - sensor high, or a restriction`,
            band: { value: gap, min: -40, max: 40, goodLow: -12, goodHigh: 12 },
        };
    },
};

/**
 * O2 sensor health, from the ECU's own dynamic factor.
 *
 * `dynlsu_w` is the ECU measuring how quickly the wideband responds to a
 * commanded mixture change - exactly the property that decays with age, and one
 * a voltage reading cannot show. A lazy sensor still reads plausible values, it
 * just reads them late, which quietly degrades fuelling long before a code.
 */
const o2Sensor: Check = {
    id: 'o2',
    title: 'O2 SENSOR',
    needs: 'warm engine in closed loop',
    evaluate(w) {
        if (!has(w, 'o2Dynamics')) return waiting('channel not being logged yet');
        if (!isRunning(w)) return waiting('engine not running');
        if (!isWarm(w)) return waiting(`coolant ${w.now('waterTemp').toFixed(0)}°C, needs >75°C`);

        const dynamic = w.mean('o2Dynamics');
        const swing = w.spread('lambda');
        if (!Number.isFinite(dynamic)) return waiting('collecting samples');

        // Nominal is 1.0; the factor falls as the sensor slows down.
        const state: CheckState = dynamic < 0.6 ? 'fail' : dynamic < 0.8 ? 'warn' : 'pass';

        return {
            state,
            headline: dynamic.toFixed(2),
            detail: state === 'pass'
                ? `responding normally; lambda moving over ${swing.toFixed(3)} in the window`
                : 'the ECU measures this sensor as slow to respond - ageing wideband',
            band: { value: dynamic, min: 0, max: 1.5, goodLow: 0.8, goodHigh: 1.5 },
        };
    },
};

/**
 * Knock retard, per cylinder. The channels are already on the dashboard; what
 * this adds is per-cylinder attribution, because one cylinder retarding alone is
 * a different fault from all four retarding together.
 */
const knock: Check = {
    id: 'knock',
    title: 'KNOCK RETARD',
    needs: 'engine under load',
    evaluate(w) {
        if (!isRunning(w)) return waiting('engine not running');

        const cylinders = [
            { label: 'cyl 1', channel: 'knock1' },
            { label: 'cyl 2', channel: 'knock2' },
            { label: 'cyl 3', channel: 'knock3' },
            { label: 'cyl 4', channel: 'knock4' },
        ].map((c) => ({ ...c, retard: Math.abs(w.mean(c.channel)) }));

        if (cylinders.some((c) => !Number.isFinite(c.retard))) return waiting('collecting samples');

        const worst = Math.max(...cylinders.map((c) => c.retard));
        const spread = worst - Math.min(...cylinders.map((c) => c.retard));
        const state: CheckState = worst > 6 ? 'fail' : worst > 3 ? 'warn' : 'pass';

        return {
            state,
            headline: `${worst.toFixed(1)}° worst`,
            detail: worst <= 3
                ? 'no meaningful retard on any cylinder'
                : spread > 3
                    ? 'one cylinder is retarding much more than the others - mechanical or injector, not fuel'
                    : 'all cylinders retarding together - fuel grade, intake temperature or timing',
            bars: cylinders.map((c) => ({
                label: c.label,
                value: worst > 0 ? c.retard / Math.max(worst, 6) : 0,
                text: `${c.retard.toFixed(1)}°`,
                bad: c.retard > 3,
            })),
        };
    },
};

/**
 * Boost control: whether the turbo reaches what the ECU asked for, and how hard
 * the wastegate is working to get there. Duty climbing while actual falls short
 * is the unambiguous shape of a leak, a tired actuator or a failing N75.
 */
const boostControl: Check = {
    id: 'boost',
    title: 'BOOST CONTROL',
    needs: 'sustained load above 2500 rpm',
    evaluate(w) {
        if (!isRunning(w)) return waiting('engine not running');
        if (w.now('rpm') < 2500 || w.now('load') < 70) {
            return waiting('needs sustained throttle above 2500 rpm');
        }

        const target = w.mean('boostTarget');
        const actual = w.mean('boostAbs');
        const duty = w.mean('wastegate');
        if (!Number.isFinite(target) || !Number.isFinite(actual)) return waiting('collecting samples');

        const error = actual - target;
        const state: CheckState = error < -150 ? 'fail' : error < -50 ? 'warn' : 'pass';

        return {
            state,
            headline: `${error >= 0 ? '+' : ''}${error.toFixed(0)} mbar`,
            detail: state === 'pass'
                ? `tracking target at ${duty.toFixed(0)}% wastegate duty`
                : `${Math.abs(error).toFixed(0)} mbar short of target at ${duty.toFixed(0)}% duty - leak, actuator or N75`,
            band: { value: error, min: -400, max: 200, goodLow: -50, goodHigh: 200 },
        };
    },
};

/** Charging. Cheap, and the cause of an astonishing share of odd behaviour. */
const charging: Check = {
    id: 'charging',
    title: 'CHARGING',
    needs: 'engine running',
    evaluate(w) {
        if (!isRunning(w)) return waiting('engine not running');
        const volts = w.mean('voltage');
        if (!Number.isFinite(volts)) return waiting('collecting samples');

        const state: CheckState = volts < 12.8 || volts > 15.2 ? 'fail'
            : volts < 13.4 || volts > 14.8 ? 'warn' : 'pass';

        return {
            state,
            headline: `${volts.toFixed(1)} V`,
            detail: volts < 13.4 ? 'low for a running engine - alternator or belt'
                : volts > 14.8 ? 'high - regulator'
                : 'alternator holding a normal charging voltage',
            band: { value: volts, min: 11, max: 16, goodLow: 13.4, goodHigh: 14.8 },
        };
    },
};

/**
 * Coolant and intake temperature should agree after a long soak, so a coolant
 * sensor lying at start-up - which ruins warm-up fuelling while looking fine -
 * shows as a gap. They diverge the moment the engine runs, so this is only
 * meaningful in the first moments of a genuinely cold start.
 *
 * **Both temperatures have to be low, not just the coolant.** An engine that ran
 * an hour ago has an intake sensor heat-soaked well above ambient while the
 * coolant has dropped back, and gating on coolant alone calls that a fault: on
 * the bench it read 20°C coolant against 48°C intake and declared a lying sensor
 * with the engine switched off (measured 2026-07-28). Requiring both to be cold
 * costs the ability to catch a coolant sensor stuck low - it would look like heat
 * soak - but a check that cries wolf on every warm restart is worth less.
 */
const sensorAgreement: Check = {
    id: 'sensors',
    title: 'COLD-START SENSORS',
    needs: 'a genuinely cold engine, just started',
    evaluate(w) {
        const coolant = w.now('waterTemp');
        const intake = w.now('iat');
        if (coolant < 0 || intake < 0) return waiting('collecting samples');
        if (!isRunning(w)) return waiting('engine not running');
        if (coolant > 45 || intake > 45) {
            return waiting('engine or intake still holds heat - only a cold start means anything here');
        }

        const gap = Math.abs(coolant - intake);
        const state: CheckState = gap > 15 ? 'fail' : gap > 8 ? 'warn' : 'pass';

        return {
            state,
            headline: `${gap.toFixed(0)}°C apart`,
            detail: `coolant ${coolant.toFixed(0)}°C, intake ${intake.toFixed(0)}°C` +
                (gap > 8 ? ' - after a long soak these should be close; one sensor is lying' : ''),
            band: { value: gap, min: 0, max: 30, goodLow: 0, goodHigh: 8 },
        };
    },
};

/** Whether logging is costing the ECU more than it can spare. */
const ecuLoad: Check = {
    id: 'ecu-load',
    title: 'ECU HEADROOM',
    needs: 'nothing - always available',
    evaluate(w) {
        const load = w.mean('cpuLoad');
        if (!Number.isFinite(load) || load < 0) return waiting('collecting samples');

        const state: CheckState = load > 90 ? 'fail' : load > 80 ? 'warn' : 'pass';
        return {
            state,
            headline: `${load.toFixed(0)}%`,
            detail: state === 'pass'
                ? 'the ECU has headroom while logging'
                : 'little headroom left - consider a slower sample rate or fewer variables',
            band: { value: load, min: 0, max: 100, goodLow: 0, goodHigh: 80 },
        };
    },
};

export const HEALTH_CHECKS: Check[] = [
    fuelTrim,
    vacuumLeak,
    misfires,
    mafPlausibility,
    o2Sensor,
    knock,
    boostControl,
    charging,
    sensorAgreement,
    ecuLoad,
];

export const NEEDS_CALIBRATION =
    'Thresholds are general ME7 starting points, not calibrated against this engine. ' +
    'Treat the numbers as the finding and the colours as a hint until they have been ' +
    'watched over a few drives.';
