import { el, ServicePage, ServicePageContext, ServicePageFactory } from '../ServicePage';

/**
 * Placeholder for the health check routine.
 *
 * It is a tile rather than nothing so the shape of the menu is settled, and so
 * that building it is one file plus the line that already registers it in
 * pages/index.ts. What it needs is not UI work: it is deciding which checks are
 * worth making and what a pass looks like, and every one of them wants a real
 * engine at the other end to calibrate against.
 */
class HealthCheckPage implements ServicePage {
    readonly id = 'health-check';
    readonly title = 'HEALTH CHECK';
    readonly summary = 'Guided checks over the live data';
    readonly comingSoon = true;

    private context: ServicePageContext;

    constructor(context: ServicePageContext) {
        this.context = context;
    }

    mount(root: HTMLElement): void {
        const panel = el('div', 'svc-panel');
        panel.append(
            el('div', 'svc-panel-title', 'NOT BUILT YET'),
            el('p', 'svc-prose',
               'A routine that reads the live channels this screen already receives and says ' +
               'whether the engine looks healthy - the checks below are the candidates, but ' +
               'each one needs thresholds calibrated against a running engine before it can ' +
               'call anything a fault.'),
        );

        const candidates = [
            ['Sensor plausibility', 'coolant, intake and ambient agree with each other on a cold start'],
            ['Boost control', 'actual boost (pvdkds_w) tracks the target (plsol) under load'],
            ['Fuelling', 'lambda returns to ~1.00 in closed loop and goes rich under boost'],
            ['Knock', 'no sustained retard on any cylinder (wkr_0..3)'],
            ['Charging', 'battery voltage sits in range with the engine running'],
            ['ECU load', 'perffilt_w leaves headroom while logging'],
            ['Stored faults', 'no active DTCs, which the fault codes screen already reads'],
        ];

        const list = el('div', 'svc-facts');
        for (const [name, detail] of candidates) {
            const row = el('div', 'svc-fact');
            row.append(el('span', 'svc-fact-name', name), el('span', 'svc-fact-value', detail));
            list.append(row);
        }
        panel.append(list);

        root.append(panel);
        void this.context;
    }
}

export const createHealthCheckPage: ServicePageFactory = (context) => new HealthCheckPage(context);
