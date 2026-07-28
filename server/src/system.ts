// What the Pi itself is doing: temperature, throttling, load, memory, disk.
//
// This is the only service operation that does not involve the ECU, and it is
// here because in a car the Pi is as likely to be the fault as the engine is. A
// dash that stutters because the board is at 85C and has dropped to half clock
// looks exactly like a dash that stutters because the K-line is struggling, and
// telling those apart at the roadside otherwise means an SSH session.
//
// Everything comes from /proc, /sys or vcgencmd, so it needs no privileges and
// costs a few milliseconds.

import { execFileSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { cpus, loadavg, release, uptime } from 'node:os';

/**
 * The bits in `vcgencmd get_throttled`.
 *
 * The low four say what is happening now; the same four at bit 16 latch whether
 * it has happened at all since boot. The latched half is the more useful one:
 * an under-voltage event during cranking is over long before anyone opens this
 * screen, but it is exactly what explains a dash that rebooted itself.
 */
const THROTTLE_BITS: Array<{ bit: number; now: string; since: string }> = [
    { bit: 0, now: 'under-voltage', since: 'under-voltage has occurred' },
    { bit: 1, now: 'ARM frequency capped', since: 'frequency capping has occurred' },
    { bit: 2, now: 'throttled', since: 'throttling has occurred' },
    { bit: 3, now: 'soft temperature limit', since: 'soft temperature limit has occurred' },
];

/** vcgencmd is absent on a dev machine; every caller treats null as "unknown". */
function vcgencmd(...args: string[]): string | null {
    try {
        return execFileSync('vcgencmd', args, { encoding: 'utf8', timeout: 2000 }).trim();
    } catch {
        return null;
    }
}

function readText(path: string): string | null {
    try {
        return readFileSync(path, 'utf8').trim();
    } catch {
        return null;
    }
}

function readNumber(path: string): number | null {
    const text = readText(path);
    if (text === null) return null;
    const value = Number(text.split('\n')[0]);
    return Number.isFinite(value) ? value : null;
}

function readThrottled(): { raw: string; now: string[]; since: string[] } | null {
    // "throttled=0x0"
    const output = vcgencmd('get_throttled');
    const match = output?.match(/0x[0-9a-fA-F]+/);
    if (!match) return null;

    const flags = Number.parseInt(match[0], 16);
    return {
        raw: match[0],
        now: THROTTLE_BITS.filter((f) => flags & (1 << f.bit)).map((f) => f.now),
        since: THROTTLE_BITS.filter((f) => flags & (1 << (f.bit + 16))).map((f) => f.since),
    };
}

function readTemperatureC(): number | null {
    // Millidegrees. Preferred over vcgencmd because it is a plain file read.
    const milli = readNumber('/sys/class/thermal/thermal_zone0/temp');
    if (milli !== null) return Math.round(milli / 100) / 10;

    const output = vcgencmd('measure_temp');           // "temp=52.1'C"
    const parsed = output?.match(/([\d.]+)/);
    return parsed ? Number(parsed[1]) : null;
}

/**
 * The active cooler, if one is fitted.
 *
 * Worth reporting because this board is not viable without it - passively cooled
 * it ran at 82-85C and stayed throttled - and because a fan is the one part here
 * that fails mechanically. A stopped fan reads as 0 RPM long before the
 * temperature climbs far enough to notice, so it is the early warning.
 *
 * `state` is the kernel's cooling step, not a speed: 0 is off and `maxState` is
 * flat out.
 */
function readFan(): { rpm: number | null; state: number | null; maxState: number | null } | null {
    let rpm: number | null = null;
    for (const hwmon of ['hwmon0', 'hwmon1', 'hwmon2', 'hwmon3', 'hwmon4', 'hwmon5']) {
        const value = readNumber(`/sys/class/hwmon/${hwmon}/fan1_input`);
        if (value !== null) { rpm = value; break; }
    }

    let state: number | null = null;
    let maxState: number | null = null;
    for (const index of [0, 1, 2, 3]) {
        const base = `/sys/class/thermal/cooling_device${index}`;
        if (readText(`${base}/type`) !== 'pwm-fan') continue;
        state = readNumber(`${base}/cur_state`);
        maxState = readNumber(`${base}/max_state`);
        break;
    }

    if (rpm === null && state === null) return null;   // no fan on this machine
    return { rpm, state, maxState };
}

function readCoreVolts(): number | null {
    const output = vcgencmd('measure_volts');          // "volt=0.7200V"
    const parsed = output?.match(/([\d.]+)/);
    return parsed ? Number(parsed[1]) : null;
}

function readMemory(): { totalMb: number; availableMb: number; usedPct: number } | null {
    const text = readText('/proc/meminfo');
    if (!text) return null;

    const field = (name: string) => {
        const match = text.match(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm'));
        return match ? Number(match[1]) : null;
    };

    const total = field('MemTotal');
    const available = field('MemAvailable');
    if (total === null || available === null) return null;

    return {
        totalMb: Math.round(total / 1024),
        availableMb: Math.round(available / 1024),
        usedPct: Math.round(((total - available) / total) * 100),
    };
}

function readDisk(): { totalGb: number; freeGb: number; usedPct: number } | null {
    try {
        const fs = statfsSync('/');
        const total = Number(fs.blocks) * Number(fs.bsize);
        const free = Number(fs.bavail) * Number(fs.bsize);
        if (!total) return null;
        return {
            totalGb: Math.round((total / 1e9) * 10) / 10,
            freeGb: Math.round((free / 1e9) * 10) / 10,
            usedPct: Math.round(((total - free) / total) * 100),
        };
    } catch {
        return null;
    }
}

function readNetwork(): { iface: string; address: string } | null {
    // Whatever carries the default route - in a car that is usually nothing, and
    // saying so is the point: it explains an unsynchronised clock.
    try {
        const output = execFileSync('ip', ['-4', '-o', 'route', 'get', '1.1.1.1'], {
            encoding: 'utf8',
            timeout: 2000,
        });
        const iface = output.match(/dev (\S+)/)?.[1];
        const address = output.match(/src (\S+)/)?.[1];
        return iface && address ? { iface, address } : null;
    } catch {
        return null;
    }
}

function readModel(): string | null {
    // device-tree strings are NUL-terminated.
    return readText('/proc/device-tree/model')?.replace(/\0/g, '') ?? null;
}

function readOsName(): string | null {
    return readText('/etc/os-release')?.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? null;
}

function readClockSynchronised(): boolean | null {
    // No RTC battery on a Pi 5: offline, the clock is whatever systemd last
    // saved, which is why the dash can show a plausible but wrong time.
    try {
        const output = execFileSync('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'], {
            encoding: 'utf8',
            timeout: 2000,
        });
        return output.trim() === 'yes';
    } catch {
        return null;
    }
}

export interface SystemInfo {
    model: string | null;
    os: string | null;
    kernel: string;
    uptimeSec: number;
    temperatureC: number | null;
    fan: { rpm: number | null; state: number | null; maxState: number | null } | null;
    coreVolts: number | null;
    throttled: { raw: string; now: string[]; since: string[] } | null;
    cpu: { cores: number; freqMhz: number | null; maxFreqMhz: number | null; load: number[] };
    memory: { totalMb: number; availableMb: number; usedPct: number } | null;
    disk: { totalGb: number; freeGb: number; usedPct: number } | null;
    network: { iface: string; address: string } | null;
    clockSynchronised: boolean | null;
    now: string;
}

export function readSystemInfo(): SystemInfo {
    const freqKhz = readNumber('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq');
    const maxKhz = readNumber('/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq');

    return {
        model: readModel(),
        os: readOsName(),
        kernel: release(),
        uptimeSec: Math.round(uptime()),
        temperatureC: readTemperatureC(),
        fan: readFan(),
        coreVolts: readCoreVolts(),
        throttled: readThrottled(),
        cpu: {
            cores: cpus().length,
            freqMhz: freqKhz !== null ? Math.round(freqKhz / 1000) : null,
            maxFreqMhz: maxKhz !== null ? Math.round(maxKhz / 1000) : null,
            load: loadavg().map((value) => Math.round(value * 100) / 100),
        },
        memory: readMemory(),
        disk: readDisk(),
        network: readNetwork(),
        clockSynchronised: readClockSynchronised(),
        now: new Date().toISOString(),
    };
}
