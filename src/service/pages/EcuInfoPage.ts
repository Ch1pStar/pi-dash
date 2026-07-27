import { button, el, ServicePage, ServicePageContext, ServicePageFactory } from '../ServicePage';

/**
 * What is at the other end: the ECU's own identification string, and what the
 * bridge thinks it is talking to.
 *
 * The id comes from KWP 0x1A 0x9B. It is worth having on screen because it is
 * the one thing that proves which box is connected - the addresses and scaling
 * this whole project uses come from a .ecu file for one specific part number
 * (8N0906018BP), and against a different ECU every reading would be quietly
 * wrong rather than obviously broken.
 */
class EcuInfoPage implements ServicePage {
    readonly id = 'ecu-info';
    readonly title = 'ECU INFO';
    readonly summary = 'Identification and bridge status';

    private context: ServicePageContext;
    private idValue: HTMLElement = el('div', 'svc-hero', '--');
    private idRaw: HTMLElement = el('div', 'svc-subtle', '');
    private status: HTMLElement = el('div', 'svc-status');
    private facts: HTMLElement = el('div', 'svc-facts');
    private readButton: HTMLButtonElement = el('button');

    private hasRead = false;
    private sinceRefreshMs = 0;

    constructor(context: ServicePageContext) {
        this.context = context;
    }

    mount(root: HTMLElement): void {
        this.readButton = button('READ ECU ID', () => this.read());

        const controls = el('div', 'svc-controls');
        controls.append(this.readButton);

        const idBlock = el('div', 'svc-panel');
        idBlock.append(el('div', 'svc-panel-title', 'ECU IDENTIFICATION'), this.idValue, this.idRaw);

        const bridgeBlock = el('div', 'svc-panel');
        bridgeBlock.append(el('div', 'svc-panel-title', 'BRIDGE'), this.facts);

        root.append(controls, this.status, idBlock, bridgeBlock);
    }

    enter(): void {
        this.sinceRefreshMs = 1e9;
        if (!this.hasRead) this.read();
    }

    private async read(): Promise<void> {
        this.readButton.disabled = true;
        this.status.textContent = 'reading...';
        this.status.classList.remove('svc-status--error');

        const response = await this.context.service.request('ecu-id');
        this.readButton.disabled = false;
        this.hasRead = true;

        if (!response.ok) {
            this.idValue.textContent = '--';
            this.idRaw.textContent = '';
            this.status.textContent = response.error ?? 'read failed';
            this.status.classList.add('svc-status--error');
            return;
        }

        this.status.textContent = '';
        this.idValue.textContent = response.data?.id || '(empty)';
        this.idRaw.textContent = `raw ${response.data?.raw ?? ''}`;
    }

    private fact(name: string, value: string): HTMLElement {
        const row = el('div', 'svc-fact');
        row.append(el('span', 'svc-fact-name', name), el('span', 'svc-fact-value', value));
        return row;
    }

    update(deltaMs: number): void {
        this.sinceRefreshMs += deltaMs;
        if (this.sinceRefreshMs < 500) return;
        this.sinceRefreshMs = 0;

        const { data } = this.context;
        const bridge = data.bridgeInfo;

        this.facts.replaceChildren(
            this.fact('link', data.isConnected ? 'connected' : 'DOWN'),
            this.fact('data', data.hasData ? `${data.sampleCount} samples` : 'no samples yet'),
            this.fact('source', bridge?.source ?? 'unknown'),
            this.fact('mode', bridge?.mock ? 'MOCK (replay - answers are canned)' : 'live Pico'),
            this.fact('channels', `${data.slots.length}`),
            this.fact('target rate', bridge ? `${bridge.rateMs} ms` : '--'),
            this.fact('.ecu file', bridge?.ecuFile ?? '--'),
        );
    }
}

export const createEcuInfoPage: ServicePageFactory = (context) => new EcuInfoPage(context);
