import { el, ServicePage, ServicePageContext, ServicePageFactory } from '../ServicePage';
import {
    HEALTH_CHECKS,
    NEEDS_CALIBRATION,
    type CheckResult,
    type Window,
} from './healthChecks';

/**
 * Health check: what the live data says about the engine.
 *
 * The checks and their thresholds live in `healthChecks.ts`; this file is the
 * window over the sample stream and the DOM.
 *
 * **It changes what the ECU logs.** Half of these need channels the dashboard
 * has no use for - mixture adaptation, per-cylinder misfire counters, the O2
 * dynamic factor - and 19 extra bytes per sample would cost the dashboard rate
 * permanently. So entering asks the bridge to switch to the larger set and
 * leaving switches back. The extra channels sit *after* the dash's own in the
 * frame, so the gauges underneath keep working the whole time; and the bridge
 * picks its decoder per frame by sample length, so the changeover cannot garble
 * anything in flight.
 *
 * Nothing is lost by only logging on demand: every one of these is ECU-side
 * state. The misfire counters and the adaptation carry on accumulating whether
 * or not we are watching - opening this screen reads them, it does not start
 * them.
 */

/** ~2s at 30Hz. Long enough to average out noise, short enough to feel live. */
const WINDOW_SAMPLES = 64;

/** Re-evaluate at this interval; the checks are cheap but the DOM is not. */
const EVALUATE_EVERY_MS = 500;

class RollingWindow implements Window {
    private readonly channels: string[];
    private readonly history: Map<string, number[]> = new Map();

    constructor(channels: string[]) {
        this.channels = channels;
        for (const channel of channels) this.history.set(channel, []);
    }

    push(read: (channel: string) => number): void {
        for (const channel of this.channels) {
            const series = this.history.get(channel)!;
            series.push(read(channel));
            if (series.length > WINDOW_SAMPLES) series.shift();
        }
    }

    clear(): void {
        for (const series of this.history.values()) series.length = 0;
    }

    get count(): number {
        return this.history.get(this.channels[0])?.length ?? 0;
    }

    /** Values excluding the -1 "not logged" marker, which would poison a mean. */
    private valid(channel: string): number[] {
        return (this.history.get(channel) ?? []).filter((v) => v >= 0);
    }

    now(channel: string): number {
        const series = this.history.get(channel);
        return series && series.length ? series[series.length - 1] : -1;
    }

    mean(channel: string): number {
        const values = this.valid(channel);
        if (values.length < 4) return NaN;
        return values.reduce((sum, v) => sum + v, 0) / values.length;
    }

    spread(channel: string): number {
        const values = this.valid(channel);
        if (values.length < 4) return 0;
        return Math.max(...values) - Math.min(...values);
    }

    delta(channel: string): number {
        const values = this.valid(channel);
        if (values.length < 4) return 0;
        return values[values.length - 1] - values[0];
    }
}

const STATE_LABEL: Record<string, string> = {
    pass: 'OK',
    warn: 'CHECK',
    fail: 'FAULT',
    waiting: 'WAITING',
};

class HealthCheckPage implements ServicePage {
    readonly id = 'health-check';
    readonly title = 'HEALTH CHECK';
    readonly summary = 'Guided checks over the live data';

    private context: ServicePageContext;
    private grid: HTMLElement = el('div', 'svc-checks');
    private status: HTMLElement = el('div', 'svc-status');

    private window: RollingWindow;
    private cards: Map<string, {
        root: HTMLElement;
        state: HTMLElement;
        headline: HTMLElement;
        detail: HTMLElement;
        band: HTMLElement;
        bars: HTMLElement;
    }> = new Map();

    private sinceEvaluateMs = 0;
    private visible = false;
    private lastSampleCount = -1;

    constructor(context: ServicePageContext) {
        this.context = context;
        // Every channel any check reads. Listed from the checks themselves would
        // be neater but they do not declare their inputs; this is the one place
        // that has to be kept in step with them.
        this.window = new RollingWindow([
            'rpm', 'waterTemp', 'iat', 'throttle', 'load', 'voltage', 'cpuLoad',
            'maf', 'lambda', 'boostAbs', 'boostTarget', 'wastegate',
            'knock1', 'knock2', 'knock3', 'knock4',
            'fuelTrim', 'misfire1', 'misfire2', 'misfire3', 'misfire4',
            'o2Dynamics', 'mafModel', 'idleIntegrator',
        ]);
    }

    mount(root: HTMLElement): void {
        const note = el('div', 'svc-note', NEEDS_CALIBRATION);

        for (const check of HEALTH_CHECKS) {
            const card = el('div', 'svc-check');

            const head = el('div', 'svc-check-head');
            const state = el('span', 'svc-check-state', STATE_LABEL.waiting);
            head.append(el('span', 'svc-check-title', check.title), state);

            const headline = el('div', 'svc-check-headline', '--');
            const detail = el('div', 'svc-check-detail', check.needs);
            const band = el('div', 'svc-check-band');
            const bars = el('div', 'svc-check-bars');

            card.append(head, headline, band, detail, bars);
            this.grid.append(card);
            this.cards.set(check.id, { root: card, state, headline, detail, band, bars });
        }

        root.append(this.status, note, this.grid);
    }

    enter(): void {
        this.visible = true;
        this.window.clear();
        this.sinceEvaluateMs = 1e9;
        this.status.textContent = 'asking the ECU for the extra channels...';
        this.status.classList.remove('svc-status--error');

        this.context.service.request('health-vars', { on: true }).then((response) => {
            if (!response.ok) {
                // Replay mode, or no Pico. The dash channels still work, so the
                // checks that only need those will run; the rest stay WAITING.
                this.status.textContent = `${response.error} - checks needing extra channels will not run`;
                this.status.classList.add('svc-status--error');
                return;
            }
            this.status.textContent = '';
        });
    }

    exit(): void {
        this.visible = false;
        // Put the dashboard's set back. Fire and forget: if it fails the gauges
        // still have their channels, because the health set is a superset.
        this.context.service.request('health-vars', { on: false });
    }

    update(deltaMs: number): void {
        if (!this.visible) return;

        // One window entry per *sample*, not per frame: the ticker runs at 60Hz
        // and samples arrive at 30, so sampling on the tick would double-count
        // and halve the real width of the window.
        const { data } = this.context;
        if (data.sampleCount !== this.lastSampleCount) {
            this.lastSampleCount = data.sampleCount;
            this.window.push((channel) => this.read(channel));
        }

        this.sinceEvaluateMs += deltaMs;
        if (this.sinceEvaluateMs < EVALUATE_EVERY_MS) return;
        this.sinceEvaluateMs = 0;
        this.evaluate();
    }

    /** Channel value by name, through the slot table the bridge sent. */
    private read(channel: string): number {
        const { data } = this.context;
        const index = data.slots.findIndex((slot) => slot.slot === channel);
        if (index < 0) return -1;
        const values = data.values;
        return index < values.length ? values[index] : -1;
    }

    private evaluate(): void {
        for (const check of HEALTH_CHECKS) {
            const card = this.cards.get(check.id);
            if (!card) continue;

            let result: CheckResult;
            try {
                result = check.evaluate(this.window);
            } catch (error) {
                // One bad check must not take the page down with it.
                result = {
                    state: 'waiting',
                    headline: '--',
                    detail: `check failed: ${(error as Error).message}`,
                };
            }

            card.root.className = `svc-check svc-check--${result.state}`;
            card.state.textContent = STATE_LABEL[result.state];
            card.headline.textContent = result.headline;
            card.detail.textContent = result.state === 'waiting'
                ? `${result.detail} — needs ${check.needs}`
                : result.detail;

            this.renderBand(card.band, result);
            this.renderBars(card.bars, result);
        }
    }

    /** A value's position inside its band, with the healthy span marked. */
    private renderBand(host: HTMLElement, result: CheckResult): void {
        if (!result.band || result.state === 'waiting') {
            host.replaceChildren();
            return;
        }

        const { value, min, max, goodLow, goodHigh } = result.band;
        const scale = (v: number) => ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * 100;

        const track = el('div', 'svc-band-track');
        const good = el('div', 'svc-band-good');
        good.style.left = `${scale(goodLow)}%`;
        good.style.width = `${Math.max(1, scale(goodHigh) - scale(goodLow))}%`;

        const marker = el('div', 'svc-band-marker');
        marker.style.left = `${scale(value)}%`;

        track.append(good, marker);
        host.replaceChildren(track);
    }

    private renderBars(host: HTMLElement, result: CheckResult): void {
        if (!result.bars || result.state === 'waiting') {
            host.replaceChildren();
            return;
        }

        host.replaceChildren(...result.bars.map((bar) => {
            const row = el('div', 'svc-check-bar');
            const fill = el('div', 'svc-check-bar-fill');
            fill.style.width = `${Math.round(Math.min(1, Math.max(0, bar.value)) * 100)}%`;
            if (bar.bad) fill.classList.add('svc-check-bar-fill--bad');

            const track = el('div', 'svc-check-bar-track');
            track.append(fill);

            row.append(
                el('span', 'svc-check-bar-label', bar.label),
                track,
                el('span', 'svc-check-bar-value', bar.text),
            );
            return row;
        }));
    }
}

export const createHealthCheckPage: ServicePageFactory = (context) => new HealthCheckPage(context);
