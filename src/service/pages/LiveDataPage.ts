import { SlotInfo } from '../../DataClient';
import { button, el, ServicePage, ServicePageContext, ServicePageFactory } from '../ServicePage';

/**
 * Every channel in the sample stream, as numbers - the VCDS "measuring blocks"
 * view.
 *
 * It reads the stream the dashboard is already receiving rather than asking the
 * ECU for anything, so opening it costs the ECU nothing. That also fixes what it
 * can show: the channels the Pico was told to log (server/src/config.ts,
 * LOGGED_VARS). Picking arbitrary channels would mean re-sending the variable
 * list, which changes the sample layout under the running dashboard - a
 * different job, deliberately not done here.
 *
 * Min/max are held since the last reset because the one thing a screen cannot do
 * is be watched while you are driving.
 */
class LiveDataPage implements ServicePage {
    readonly id = 'live-data';
    readonly title = 'LIVE DATA';
    readonly summary = 'Every logged channel, with min/max';

    private context: ServicePageContext;
    private body: HTMLElement = el('div');
    private tableBody: HTMLElement = el('div', 'svc-rows');
    private status: HTMLElement = el('div', 'svc-status');

    private slots: SlotInfo[] = [];
    private cells: Array<{ value: HTMLElement; min: HTMLElement; max: HTMLElement }> = [];
    private extremes: Array<{ min: number; max: number }> = [];

    private frozen = false;
    private sinceRedrawMs = 0;
    private rateWindowMs = 0;
    private rateWindowSamples = 0;
    private rateHz = 0;

    constructor(context: ServicePageContext) {
        this.context = context;
    }

    mount(root: HTMLElement): void {
        this.body = root;

        const controls = el('div', 'svc-controls');
        const freeze = button('FREEZE', () => {
            this.frozen = !this.frozen;
            freeze.textContent = this.frozen ? 'RESUME' : 'FREEZE';
            freeze.classList.toggle('svc-button--on', this.frozen);
        });
        controls.append(freeze, button('RESET MIN/MAX', () => this.resetExtremes()));

        const header = el('div', 'svc-row svc-row--head');
        header.append(
            el('span', 'svc-cell svc-cell--name', 'CHANNEL'),
            el('span', 'svc-cell svc-cell--value', 'VALUE'),
            el('span', 'svc-cell svc-cell--unit', 'UNIT'),
            el('span', 'svc-cell svc-cell--minmax', 'MIN'),
            el('span', 'svc-cell svc-cell--minmax', 'MAX'),
        );

        root.append(controls, this.status, header, this.tableBody);
    }

    enter(): void {
        this.sinceRedrawMs = 1e9; // redraw on the first frame rather than in 200ms
    }

    private resetExtremes(): void {
        this.extremes = this.slots.map(() => ({ min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY }));
        for (const cell of this.cells) {
            cell.min.textContent = '--';
            cell.max.textContent = '--';
        }
    }

    /** Rebuild when the bridge's hello arrives, or if it ever changes shape. */
    private rebuild(slots: SlotInfo[]): void {
        this.slots = slots;
        this.cells = [];
        this.tableBody.replaceChildren();

        for (const slot of slots) {
            const row = el('div', 'svc-row');

            const name = el('span', 'svc-cell svc-cell--name');
            name.append(el('span', 'svc-name', slot.slot));
            name.append(el('span', 'svc-subname', slot.source));
            // The .ecu comment is the ECU vendor's own German description; it is
            // the only place some of these names are explained at all.
            if (slot.comment) name.title = `${slot.label} - ${slot.comment}`;

            const value = el('span', 'svc-cell svc-cell--value', '--');
            const unit = el('span', 'svc-cell svc-cell--unit', slot.unit || '');
            const min = el('span', 'svc-cell svc-cell--minmax', '--');
            const max = el('span', 'svc-cell svc-cell--minmax', '--');

            row.append(name, value, unit, min, max);
            this.tableBody.append(row);
            this.cells.push({ value, min, max });
        }

        this.resetExtremes();
    }

    update(deltaMs: number): void {
        const { data } = this.context;
        const slots = data.slots;
        if (slots !== this.slots) this.rebuild(slots);

        // Sample rate from what actually arrived, over a 1s window.
        this.rateWindowMs += deltaMs;
        if (this.rateWindowMs >= 1000) {
            const received = data.sampleCount - this.rateWindowSamples;
            this.rateHz = (received * 1000) / this.rateWindowMs;
            this.rateWindowSamples = data.sampleCount;
            this.rateWindowMs = 0;
        }

        // Extremes track every sample; only the DOM is rate limited, because 30
        // updates a second is both unreadable and the expensive part.
        const values = data.values;
        if (!this.frozen && data.hasData) {
            for (let i = 0; i < this.extremes.length && i < values.length; i++) {
                const value = values[i];
                if (value < this.extremes[i].min) this.extremes[i].min = value;
                if (value > this.extremes[i].max) this.extremes[i].max = value;
            }
        }

        this.sinceRedrawMs += deltaMs;
        if (this.frozen || this.sinceRedrawMs < 200) return;
        this.sinceRedrawMs = 0;

        const bridge = data.bridgeInfo;
        this.status.textContent = data.hasData
            ? `${this.rateHz.toFixed(1)} Hz   ${data.sampleCount} samples   ${bridge?.source ?? ''}`
            : `waiting for samples   ${bridge?.source ?? ''}`;

        for (let i = 0; i < this.cells.length; i++) {
            const decimals = this.slots[i].decimals;
            const cell = this.cells[i];
            cell.value.textContent = data.hasData && i < values.length
                ? values[i].toFixed(decimals)
                : '--';
            cell.min.textContent = Number.isFinite(this.extremes[i].min)
                ? this.extremes[i].min.toFixed(decimals)
                : '--';
            cell.max.textContent = Number.isFinite(this.extremes[i].max)
                ? this.extremes[i].max.toFixed(decimals)
                : '--';
        }
    }
}

export const createLiveDataPage: ServicePageFactory = (context) => new LiveDataPage(context);
