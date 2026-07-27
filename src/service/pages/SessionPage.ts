import { button, el, ServicePage, ServicePageContext, ServicePageFactory } from '../ServicePage';

/**
 * Driving the ECU session by hand, plus the Pico's own log.
 *
 * The bridge runs this sequence itself at startup when a Pico is attached, so
 * this page is for when that did not happen or stopped working: a dropped KWP
 * session, a Pico reset, a bench session that needs bringing back up. The order
 * is the same one the firmware documents - connect, install the handler, then
 * stream - and the buttons are laid out in it.
 *
 * INSTALL HANDLER carries a real hazard, which is why it says so on screen:
 * re-running it while a handler is already live breaks memory read/write for the
 * rest of that session (the write chunks travel through the handler's own
 * service table and undo the copy of the original). The cure is a reconnect
 * first, which is exactly the button to its left.
 */
class SessionPage implements ServicePage {
    readonly id = 'session';
    readonly title = 'SESSION';
    readonly summary = 'Connect, install handler, stream';

    private context: ServicePageContext;
    private status: HTMLElement = el('div', 'svc-status');
    private logPane: HTMLElement = el('div', 'svc-log');
    private buttons: HTMLButtonElement[] = [];
    private logRevisionShown = -1;

    constructor(context: ServicePageContext) {
        this.context = context;
    }

    mount(root: HTMLElement): void {
        // Long ones: a 5-baud init is ~3s of line idle before a byte moves, and
        // an install is a whole handler over the K-line.
        const controls = el('div', 'svc-controls');
        this.buttons = [
            button('CONNECT', () => this.run('connect', 'connect', 30000)),
            button('INSTALL HANDLER', () => this.run('start-logging', 'install handler', 45000),
                   'svc-button--danger'),
            button('STREAM ON', () => this.run('stream-start', 'start streaming', 10000,
                                               { intervalMs: this.context.data.bridgeInfo?.rateMs ?? 33 })),
            button('STREAM OFF', () => this.run('stream-stop', 'stop streaming', 10000)),
            button('DISCONNECT', () => this.run('disconnect', 'disconnect', 10000)),
        ];
        controls.append(...this.buttons);

        const warning = el('div', 'svc-note',
            'Install only on a fresh session: re-installing over a live handler breaks ' +
            'memory read/write until you reconnect.');

        const logBlock = el('div', 'svc-panel svc-panel--grow');
        logBlock.append(el('div', 'svc-panel-title', 'PICO LOG'), this.logPane);

        root.append(controls, warning, this.status, logBlock);
    }

    enter(): void {
        this.logRevisionShown = -1; // force one redraw
    }

    private async run(op: string, what: string, timeoutMs: number,
                      args: Record<string, unknown> = {}): Promise<void> {
        for (const node of this.buttons) node.disabled = true;
        this.status.classList.remove('svc-status--error', 'svc-status--ok');
        this.status.textContent = `${what}...`;
        this.context.service.note(`> ${what}`);

        const response = await this.context.service.request(op, args, timeoutMs);
        for (const node of this.buttons) node.disabled = false;

        this.status.textContent = response.ok ? `${what}: ok` : `${what}: ${response.error}`;
        this.status.classList.toggle('svc-status--ok', response.ok);
        this.status.classList.toggle('svc-status--error', !response.ok);
    }

    update(): void {
        const { service } = this.context;
        if (service.logsRevision === this.logRevisionShown) return;
        this.logRevisionShown = service.logsRevision;

        // The Pico can produce a burst (an install logs per chunk); the last
        // screenful is the part anyone reads.
        const lines = service.logs.slice(-60);
        this.logPane.replaceChildren(
            ...lines.map((line) => el('div', 'svc-log-line', line)),
        );
        this.logPane.scrollTop = this.logPane.scrollHeight;
    }
}

export const createSessionPage: ServicePageFactory = (context) => new SessionPage(context);
