/**
 * Display filters that decouple the ~30Hz sample stream from 60fps rendering.
 *
 * Sampling faster is not the answer to stepped gauges: the ECU updates most
 * variables on 10/20/100ms rasters, so a higher rate mostly re-reads unchanged
 * bytes and costs ECU CPU (~0.18% per 100 bytes/s - see server/CLAUDE.md).
 * Interpolating on the display side is free and looks better.
 *
 * Everything here is driven by elapsed milliseconds rather than frame counts,
 * so a dropped frame changes nothing about how fast a needle moves.
 */

/** Value below which a reading is treated as "no data" rather than a number. */
const NO_DATA = 0;

/**
 * Exponential approach to the latest sample. Use for anything continuous - a
 * needle, a bar, a sweeping gauge.
 *
 * `tauMs` is the time to cover ~63% of a step. It buys smoothness with latency,
 * so keep it near the sample interval: much larger and the gauge visibly lags
 * the car.
 */
export class Smoothed {
    private value: number | null = null;
    private readonly tauMs: number;

    constructor(tauMs: number) {
        this.tauMs = tauMs;
    }

    update(target: number, deltaMs: number): number {
        // Hold the last good value through a dropout rather than slewing to -1.
        if (target < NO_DATA) return this.value ?? 0;

        if (this.value === null || deltaMs <= 0) {
            this.value = target;
            return target;
        }

        const alpha = 1 - Math.exp(-deltaMs / this.tauMs);
        this.value += (target - this.value) * alpha;
        return this.value;
    }

    reset(): void {
        this.value = null;
    }
}

/**
 * Holds a value steady and only adopts a new one every `intervalMs`.
 *
 * For numeric readouts. Digits changing 30 times a second cannot be read; this
 * is why production clusters damp their numeric fields. Deliberately not
 * smoothed - a rounded average of a moving value is misleading in a way a
 * slightly stale exact reading is not.
 */
export class RateLimited {
    private value = 0;
    private elapsedMs = 0;
    private primed = false;
    private readonly intervalMs: number;

    constructor(intervalMs: number) {
        this.intervalMs = intervalMs;
    }

    update(target: number, deltaMs: number): number {
        if (target < NO_DATA) return this.value;

        this.elapsedMs += deltaMs;
        if (!this.primed || this.elapsedMs >= this.intervalMs) {
            this.value = target;
            this.elapsedMs = 0;
            this.primed = true;
        }
        return this.value;
    }

    reset(): void {
        this.primed = false;
        this.elapsedMs = 0;
        this.value = 0;
    }
}

/**
 * Latches the highest value seen and holds it before letting it fall back.
 *
 * For knock retard, which is the one channel where a single sample matters: a
 * couple of degrees pulled for one sample is exactly the event worth seeing,
 * and both smoothing and rate limiting would hide it.
 */
export class PeakHold {
    private value = 0;
    private holdRemainingMs = 0;
    private readonly holdMs: number;

    constructor(holdMs: number) {
        this.holdMs = holdMs;
    }

    update(target: number, deltaMs: number): number {
        if (target < NO_DATA) return this.value;

        if (target >= this.value) {
            this.value = target;
            this.holdRemainingMs = this.holdMs;
            return this.value;
        }

        this.holdRemainingMs -= deltaMs;
        if (this.holdRemainingMs <= 0) {
            this.value = target;
        }
        return this.value;
    }

    reset(): void {
        this.value = 0;
        this.holdRemainingMs = 0;
    }
}
