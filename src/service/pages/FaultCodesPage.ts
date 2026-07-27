import { button, el, ServicePage, ServicePageContext, ServicePageFactory } from '../ServicePage';

/** One decoded fault code, as server/src/dtc.ts sends it. */
interface Dtc {
    code: string;
    raw: number;
    status: number;
    description: string | null;
    subsystem: string;
    state: string;
    symptom: string;
    testComplete: boolean;
    milOn: boolean;
}

/**
 * Read and clear stored fault codes (KWP 0x18 / 0x14).
 *
 * The decoding is the bridge's - see server/src/dtc.ts - so this page renders
 * and does not interpret. Two things it deliberately does:
 *
 *  - **Clearing takes two taps.** It is the one destructive thing on this screen
 *    and freezing-frame data is gone for good afterwards.
 *  - **It re-reads after clearing**, because on this car most stored codes are
 *    live wiring faults that come straight back. Showing the codes again is the
 *    honest outcome, and hiding them behind an "erased" message would not be.
 */
class FaultCodesPage implements ServicePage {
    readonly id = 'fault-codes';
    readonly title = 'FAULT CODES';
    readonly summary = 'Read and clear stored DTCs';

    private context: ServicePageContext;
    private list: HTMLElement = el('div', 'svc-dtc-list');
    private status: HTMLElement = el('div', 'svc-status');
    private readButton: HTMLButtonElement = el('button');
    private clearButton: HTMLButtonElement = el('button');

    private busy = false;
    private confirmingClear = false;
    private hasRead = false;

    constructor(context: ServicePageContext) {
        this.context = context;
    }

    mount(root: HTMLElement): void {
        this.readButton = button('READ CODES', () => this.read());
        this.clearButton = button('CLEAR CODES', () => this.clear(), 'svc-button--danger');

        const controls = el('div', 'svc-controls');
        controls.append(this.readButton, this.clearButton);

        root.append(controls, this.status, this.list);
        this.setStatus('not read yet');
    }

    enter(): void {
        // One tap fewer for the thing everyone opens this page to do.
        if (!this.hasRead) this.read();
    }

    exit(): void {
        this.resetConfirm();
    }

    private setStatus(text: string, kind: 'ok' | 'error' | 'plain' = 'plain'): void {
        this.status.textContent = text;
        this.status.classList.toggle('svc-status--error', kind === 'error');
        this.status.classList.toggle('svc-status--ok', kind === 'ok');
    }

    private setBusy(busy: boolean): void {
        this.busy = busy;
        this.readButton.disabled = busy;
        this.clearButton.disabled = busy;
    }

    private resetConfirm(): void {
        this.confirmingClear = false;
        this.clearButton.textContent = 'CLEAR CODES';
        this.clearButton.classList.remove('svc-button--armed');
    }

    private async read(): Promise<void> {
        if (this.busy) return;
        this.resetConfirm();
        this.setBusy(true);
        this.setStatus('reading...');

        const response = await this.context.service.request('read-dtcs');
        this.setBusy(false);
        this.hasRead = true;

        if (!response.ok) {
            this.list.replaceChildren();
            this.setStatus(response.error ?? 'read failed', 'error');
            return;
        }

        const dtcs: Dtc[] = response.data?.dtcs ?? [];
        this.render(dtcs);

        if (response.data?.truncated) {
            this.setStatus(
                `the ECU reported ${response.data.reported} codes but sent only ${dtcs.length}`,
                'error');
        } else if (dtcs.length === 0) {
            this.setStatus('no fault codes stored', 'ok');
        } else {
            this.setStatus(`${dtcs.length} fault code${dtcs.length === 1 ? '' : 's'} stored`);
        }
    }

    private async clear(): Promise<void> {
        if (this.busy) return;

        if (!this.confirmingClear) {
            this.confirmingClear = true;
            this.clearButton.textContent = 'CONFIRM CLEAR';
            this.clearButton.classList.add('svc-button--armed');
            this.setStatus('tap again to erase all stored codes and freeze frames');
            return;
        }

        this.resetConfirm();
        this.setBusy(true);
        this.setStatus('clearing...');

        const response = await this.context.service.request('clear-dtcs');
        this.setBusy(false);

        if (!response.ok) {
            this.setStatus(response.error ?? 'clear failed', 'error');
            return;
        }

        this.setStatus('cleared - re-reading');
        await this.read();
    }

    private render(dtcs: Dtc[]): void {
        this.list.replaceChildren();

        if (dtcs.length === 0) {
            this.list.append(el('div', 'svc-empty', 'No stored fault codes.'));
            return;
        }

        for (const dtc of dtcs) {
            const item = el('div', 'svc-dtc');
            if (dtc.milOn) item.classList.add('svc-dtc--mil');

            const head = el('div', 'svc-dtc-head');
            head.append(el('span', 'svc-dtc-code', dtc.code));
            head.append(el('span', 'svc-dtc-desc',
                // Say plainly that there is no entry rather than inventing one.
                dtc.description ?? `no description - ${dtc.subsystem}`));
            if (dtc.milOn) head.append(el('span', 'svc-tag svc-tag--mil', 'MIL'));

            const detail = el('div', 'svc-dtc-detail');
            detail.append(el('span', 'svc-tag', dtc.state));
            detail.append(el('span', 'svc-tag', dtc.symptom));
            detail.append(el('span', 'svc-tag',
                dtc.testComplete ? 'test complete' : 'test incomplete'));
            detail.append(el('span', 'svc-tag svc-tag--raw',
                `raw ${dtc.raw.toString(16).toUpperCase().padStart(4, '0')}` +
                ` status ${dtc.status.toString(16).toUpperCase().padStart(2, '0')}`));

            item.append(head, detail);
            this.list.append(item);
        }
    }
}

export const createFaultCodesPage: ServicePageFactory = (context) => new FaultCodesPage(context);
