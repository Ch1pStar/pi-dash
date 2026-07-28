import { button, el, ServicePage, ServicePageContext, ServicePageFactory } from '../ServicePage';

/**
 * The Pi's own vital signs.
 *
 * Every other page on this screen asks the engine a question; this one asks the
 * computer. It is here because in a car the two fail in ways that look alike
 * from the driver's seat: a dash that stutters because the board is at 85C and
 * has dropped to half clock is indistinguishable from one that stutters because
 * the K-line is struggling, and there is no terminal to check on.
 *
 * The headline is temperature and throttling rather than anything else, because
 * those are the two that actually bite: a Pi 5 with no active cooler behind a
 * dash panel in summer will reach its limit, and a supply that sags during
 * cranking latches an under-voltage flag that explains a reboot nobody saw.
 */

/** Above this the board is close enough to the 85C soft limit to say so. */
const TEMP_WARN_C = 70;
const TEMP_ALERT_C = 80;

/**
 * Which GL implementation PIXI actually got.
 *
 * Read once, from the browser rather than the bridge, because it is the only
 * place that knows: the bridge can see that a GPU exists, but not whether
 * Chromium decided to use it. On a Pi with a panel attached this should name
 * the v3d hardware; "SwiftShader" means everything is being drawn on the CPU,
 * which is the difference between a dash that keeps up and one that does not.
 */
function readRenderer(): { name: string; software: boolean } | null {
    try {
        const canvas = document.createElement('canvas');
        const gl = (canvas.getContext('webgl2') ??
                    canvas.getContext('webgl')) as WebGLRenderingContext | null;
        if (!gl) return { name: 'no WebGL context', software: true };

        const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
        const name = debugInfo
            ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL))
            : String(gl.getParameter(gl.RENDERER));

        // SwiftShader is Chromium's CPU rasteriser; llvmpipe is Mesa's.
        const software = /swiftshader|llvmpipe|softpipe/i.test(name);
        return { name, software };
    } catch {
        return null;
    }
}

class SystemInfoPage implements ServicePage {
    readonly id = 'system-info';
    readonly title = 'PI SYSTEM';
    readonly summary = 'Temperature, power and load';

    private context: ServicePageContext;

    private temp: HTMLElement = el('div', 'svc-hero', '--');
    private tempNote: HTMLElement = el('div', 'svc-subtle', '');
    private throttleNow: HTMLElement = el('div', 'svc-status');
    private throttleSince: HTMLElement = el('div', 'svc-note');
    private facts: HTMLElement = el('div', 'svc-facts');
    private about: HTMLElement = el('div', 'svc-facts');
    private status: HTMLElement = el('div', 'svc-status');
    private refreshButton: HTMLButtonElement = el('button');

    private sincePollMs = 0;
    private inFlight = false;
    private visible = false;

    // Resolved on first render, not at construction. Every page in the registry
    // is built during app startup, and probing WebGL there runs before the dash
    // itself has a renderer - too early to be asking, and a failure at that
    // point takes the whole service menu down with it.
    private renderer: { name: string; software: boolean } | null | undefined;

    constructor(context: ServicePageContext) {
        this.context = context;
    }

    mount(root: HTMLElement): void {
        this.refreshButton = button('REFRESH', () => this.read());

        const controls = el('div', 'svc-controls');
        controls.append(this.refreshButton);

        const thermal = el('div', 'svc-panel');
        thermal.append(
            el('div', 'svc-panel-title', 'SOC TEMPERATURE'),
            this.temp,
            this.tempNote,
            this.throttleNow,
            this.throttleSince,
        );

        const live = el('div', 'svc-panel');
        live.append(el('div', 'svc-panel-title', 'LOAD AND RESOURCES'), this.facts);

        const about = el('div', 'svc-panel');
        about.append(el('div', 'svc-panel-title', 'THIS MACHINE'), this.about);

        root.append(controls, this.status, thermal, live, about);
    }

    enter(): void {
        this.visible = true;
        this.sincePollMs = 1e9;      // read immediately rather than after the interval
    }

    exit(): void {
        this.visible = false;
    }

    /**
     * Polls while open. The request costs a few file reads and one vcgencmd on
     * the bridge, so a 2s cadence is cheap - and temperature only moves on that
     * sort of timescale anyway.
     */
    update(deltaMs: number): void {
        if (!this.visible) return;
        this.sincePollMs += deltaMs;
        if (this.sincePollMs < 2000) return;
        this.sincePollMs = 0;
        this.read();
    }

    private async read(): Promise<void> {
        if (this.inFlight) return;     // a slow answer must not stack up behind the timer
        this.inFlight = true;
        this.refreshButton.disabled = true;

        const response = await this.context.service.request('system-info');

        this.inFlight = false;
        this.refreshButton.disabled = false;

        if (!response.ok) {
            this.status.textContent = response.error ?? 'read failed';
            this.status.classList.add('svc-status--error');
            return;
        }

        this.status.textContent = '';
        this.status.classList.remove('svc-status--error');
        this.render(response.data);
    }

    private fact(name: string, value: string, level: '' | 'warn' | 'alert' = ''): HTMLElement {
        const row = el('div', 'svc-fact');
        const valueNode = el('span', 'svc-fact-value', value);
        if (level) valueNode.classList.add(`svc-fact-value--${level}`);
        row.append(el('span', 'svc-fact-name', name), valueNode);
        return row;
    }

    private render(info: any): void {
        if (this.renderer === undefined) this.renderer = readRenderer();

        // --- temperature -----------------------------------------------------
        const celsius: number | null = info.temperatureC ?? null;
        this.temp.textContent = celsius === null ? '--' : `${celsius.toFixed(1)} °C`;
        this.temp.classList.remove('svc-hero--warn', 'svc-hero--alert');
        if (celsius !== null && celsius >= TEMP_ALERT_C) this.temp.classList.add('svc-hero--alert');
        else if (celsius !== null && celsius >= TEMP_WARN_C) this.temp.classList.add('svc-hero--warn');

        const freq = info.cpu?.freqMhz;
        const maxFreq = info.cpu?.maxFreqMhz;
        this.tempNote.textContent = freq && maxFreq
            ? `CPU ${freq} MHz of ${maxFreq} MHz`
            : '';

        // --- throttling ------------------------------------------------------
        // The latched flags matter as much as the live ones: an under-voltage
        // during cranking is long over by the time anyone looks at this screen.
        const throttled = info.throttled;
        if (!throttled) {
            this.throttleNow.textContent = 'throttle status unavailable (not a Pi?)';
            this.throttleNow.className = 'svc-status';
            this.throttleSince.textContent = '';
        } else if (throttled.now.length === 0 && throttled.since.length === 0) {
            this.throttleNow.textContent = 'no throttling, no under-voltage since boot';
            this.throttleNow.className = 'svc-status svc-status--ok';
            this.throttleSince.textContent = '';
        } else {
            this.throttleNow.textContent = throttled.now.length
                ? `NOW: ${throttled.now.join(', ')}`
                : 'nothing active right now';
            this.throttleNow.className = throttled.now.length
                ? 'svc-status svc-status--error'
                : 'svc-status svc-status--ok';
            this.throttleSince.textContent = throttled.since.length
                ? `since boot: ${throttled.since.join(', ')}`
                : '';
        }

        // --- load and resources ---------------------------------------------
        const memory = info.memory;
        const disk = info.disk;
        const load: number[] = info.cpu?.load ?? [];
        const cores: number = info.cpu?.cores ?? 1;

        // Load average is per-core-seconds, so it only means anything against
        // the core count - 4.0 is flat out on this board, not a crisis.
        const load1 = load[0] ?? 0;
        const loadLevel = load1 >= cores ? 'alert' : load1 >= cores * 0.7 ? 'warn' : '';

        // A fan that has stopped reads 0 RPM long before the temperature climbs
        // far enough to notice, which makes this the early warning rather than a
        // curiosity. No fan fitted at all is worth flagging on this board too:
        // passively cooled it throttled all day.
        const fan = info.fan;
        const fanText = !fan ? 'none fitted'
            : fan.rpm === null ? `step ${fan.state ?? '?'} of ${fan.maxState ?? '?'}`
            : `${fan.rpm} rpm  (step ${fan.state ?? '?'} of ${fan.maxState ?? '?'})`;
        const fanLevel = !fan ? 'warn' : fan.rpm === 0 ? 'alert' : '';

        this.facts.replaceChildren(
            this.fact('fan', fanText, fanLevel),
            this.fact('core voltage',
                info.coreVolts === null ? '--' : `${info.coreVolts.toFixed(3)} V`),
            this.fact('load average',
                load.length ? `${load.join('  ')}   (${cores} cores)` : '--',
                loadLevel),
            this.fact('memory', memory
                ? `${memory.usedPct}% used - ${memory.availableMb} MB free of ${memory.totalMb} MB`
                : '--',
                memory && memory.usedPct >= 90 ? 'alert' : ''),
            this.fact('disk', disk
                ? `${disk.usedPct}% used - ${disk.freeGb} GB free of ${disk.totalGb} GB`
                : '--',
                disk && disk.usedPct >= 90 ? 'alert' : ''),
            this.fact('uptime', formatUptime(info.uptimeSec)),
        );

        // --- identity --------------------------------------------------------
        // Clock sync earns its place here: with no RTC battery and no network,
        // the time this dash displays is whatever systemd last saved, so a
        // plausible-looking clock can be hours out.
        const network = info.network;
        this.about.replaceChildren(
            this.fact('model', info.model ?? '--'),
            this.fact('os', info.os ?? '--'),
            this.fact('kernel', info.kernel ?? '--'),
            this.fact('rendering',
                this.renderer === null ? '--'
                : this.renderer.software ? `SOFTWARE - ${this.renderer.name}`
                : this.renderer.name,
                this.renderer?.software ? 'warn' : ''),
            this.fact('network', network ? `${network.address} on ${network.iface}` : 'offline'),
            this.fact('clock',
                info.clockSynchronised === null ? '--'
                : info.clockSynchronised ? 'synchronised'
                : 'NOT synchronised - displayed time may be wrong',
                info.clockSynchronised === false ? 'warn' : ''),
        );
    }
}

function formatUptime(seconds: number): string {
    if (!Number.isFinite(seconds)) return '--';
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days) return `${days}d ${hours}h ${minutes}m`;
    if (hours) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
}

export const createSystemInfoPage: ServicePageFactory = (context) => new SystemInfoPage(context);
