import { DataClient } from '../DataClient';
import { ServiceClient } from './ServiceClient';
import { button, el, ServicePage, ServicePageContext } from './ServicePage';
import { SERVICE_PAGES } from './pages';

/**
 * The service screen: a menu of diagnostic functions, and the shell they live in.
 *
 * It is DOM over the PIXI canvas rather than more PIXI. The dashboard is gauges
 * - continuous values that want a renderer - while this is lists, long fault
 * descriptions and buttons big enough to hit on a touchscreen, all of which the
 * browser already does better than anything we would write in Container and
 * Text. The canvas keeps rendering underneath; nothing about the dash changes
 * when this is open.
 *
 * Ways in: the SERVICE button pinned to the corner, or the S key. Escape goes
 * back one level and then out, so there is always a way home from a car park.
 */
export class ServiceScreen {
    private data: DataClient;
    private service: ServiceClient;
    private context: ServicePageContext;

    private root: HTMLElement = el('div', 'svc-root');
    private launcher: HTMLButtonElement = el('button');
    private title: HTMLElement = el('div', 'svc-title', 'SERVICE');
    private badge: HTMLElement = el('span', 'svc-badge', 'MOCK DATA');
    private link: HTMLElement = el('span', 'svc-link');
    private backButton: HTMLButtonElement = el('button');
    private menu: HTMLElement = el('div', 'svc-menu');
    private content: HTMLElement = el('div', 'svc-content');

    private pages: ServicePage[] = [];
    private mounted: Map<ServicePage, HTMLElement> = new Map();
    private current: ServicePage | null = null;
    private open: boolean = false;

    constructor(data: DataClient, service: ServiceClient) {
        this.data = data;
        this.service = service;
        this.context = { data, service };
        this.pages = SERVICE_PAGES.map((create) => create(this.context));
    }

    /** Build the DOM and attach it over the canvas. */
    init(): void {
        this.launcher = button('SERVICE', () => this.show(), 'svc-launcher');
        this.backButton = button('BACK', () => this.back(), 'svc-back');

        const header = el('div', 'svc-header');
        header.append(this.backButton, this.title, this.link, this.badge);

        for (const page of this.pages) {
            const tile = el('button', 'svc-tile');
            tile.append(el('span', 'svc-tile-title', page.title));
            tile.append(el('span', 'svc-tile-summary', page.summary));
            if (page.comingSoon) {
                tile.classList.add('svc-tile--soon');
                tile.append(el('span', 'svc-tag svc-tag--soon', 'SOON'));
            }
            tile.addEventListener('click', () => this.openPage(page));
            this.menu.append(tile);
        }

        this.content.append(this.menu);
        this.root.append(header, this.content);
        this.root.classList.add('svc-hidden');

        document.body.append(this.launcher, this.root);

        window.addEventListener('keydown', (event) => this.onKey(event));
        this.refreshHeader();
    }

    private onKey(event: KeyboardEvent): void {
        if (event.key === 'Escape') {
            if (this.open) this.back();
            return;
        }
        if (event.key === 's' || event.key === 'S') {
            if (this.open) this.hide();
            else this.show();
        }
    }

    show(): void {
        this.open = true;
        this.root.classList.remove('svc-hidden');
        this.launcher.classList.add('svc-hidden');
        this.refreshHeader();
    }

    hide(): void {
        this.open = false;
        this.leavePage();
        this.root.classList.add('svc-hidden');
        this.launcher.classList.remove('svc-hidden');
    }

    /** Back out of a page to the menu, or off the screen entirely. */
    private back(): void {
        if (this.current) {
            this.leavePage();
            this.menu.classList.remove('svc-hidden');
            this.refreshHeader();
            return;
        }
        this.hide();
    }

    private leavePage(): void {
        if (!this.current) return;
        this.current.exit?.();
        this.mounted.get(this.current)?.classList.add('svc-hidden');
        this.current = null;
    }

    private openPage(page: ServicePage): void {
        this.leavePage();

        // Built on first visit and kept: these pages hold state worth returning
        // to (min/max, the last read, the log), and rebuilding would drop it.
        let body = this.mounted.get(page);
        if (!body) {
            body = el('div', 'svc-page');
            page.mount(body);
            this.content.append(body);
            this.mounted.set(page, body);
        }

        body.classList.remove('svc-hidden');
        this.menu.classList.add('svc-hidden');
        this.current = page;
        page.enter?.();
        this.refreshHeader();
    }

    private headerState: string = '';

    // Called every frame, so it writes to the DOM only when something changed.
    private refreshHeader(): void {
        const connected = this.data.isConnected;
        const state = `${this.current?.id ?? ''}|${connected}|${this.service.isMock}`;
        if (state === this.headerState) return;
        this.headerState = state;

        this.title.textContent = this.current ? this.current.title : 'SERVICE';
        this.backButton.textContent = this.current ? 'BACK' : 'CLOSE';
        this.badge.classList.toggle('svc-hidden', !this.service.isMock);
        this.link.textContent = connected ? 'BRIDGE OK' : 'NO BRIDGE';
        this.link.classList.toggle('svc-link--down', !connected);
    }

    /**
     * Driven from the App ticker, so pages animate on the same clock as the
     * dash and stop costing anything the moment the screen is closed.
     */
    update(deltaMs: number): void {
        if (!this.open) return;
        this.refreshHeader();
        this.current?.update?.(deltaMs);
    }
}
