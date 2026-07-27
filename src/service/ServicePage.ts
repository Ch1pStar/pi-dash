import { DataClient } from '../DataClient';
import { ServiceClient } from './ServiceClient';

/**
 * One screen behind a button on the service menu.
 *
 * Adding a service function should be one new file implementing this plus one
 * line in pages/index.ts - that is the whole point of the shape. The shell owns
 * navigation, the header and the mock badge; a page owns only its own body.
 */
export interface ServicePageContext {
    service: ServiceClient;
    data: DataClient;
}

export interface ServicePage {
    /** Stable id, used for nothing but debugging today. */
    readonly id: string;
    /** Button caption. Two short words fit best. */
    readonly title: string;
    /** One line under the caption on the menu tile. */
    readonly summary: string;
    /** A tile that is visibly there but not yet built. */
    readonly comingSoon?: boolean;

    /** Build the body once, into the element given. */
    mount(root: HTMLElement): void;
    /** Entering the page. A good place to kick off a read. */
    enter?(): void;
    /** Leaving it. Stop anything expensive. */
    exit?(): void;
    /** Called every animation frame while visible. */
    update?(deltaMs: number): void;
}

export type ServicePageFactory = (context: ServicePageContext) => ServicePage;

/** Terse DOM builder - these pages are all lists, headers and buttons. */
export function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export function button(caption: string, onClick: () => void, className = ''): HTMLButtonElement {
    const node = el('button', `svc-button ${className}`.trim(), caption);
    node.addEventListener('click', onClick);
    return node;
}
