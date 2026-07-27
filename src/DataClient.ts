
/**
 * Stoichiometric air-fuel ratio, used to turn lambda into AFR.
 *
 * 14.7:1 is petrol. Change it for another fuel - E85 is about 9.77:1, E10 about
 * 14.1:1 - or the AFR readout will be wrong even though lambda is right. Lambda
 * itself is fuel-independent, which is why the link carries lambda and only the
 * display converts.
 */
export const STOICH_AFR = 14.7;

/**
 * Receives dash data from the bridge (see server/) over a WebSocket.
 *
 * The wire format is one binary message per sample: a Float32Array with one
 * entry per name in `ecuVarsConfig`, in that order. The server derives its
 * layout from the same list (server/src/config.ts, DASH_SLOTS), so the two must
 * agree - which is why the getters below look their index up by name instead of
 * hardcoding it.
 */
export class DataClient {

    private connection!: WebSocket;
    // Fallback only; App.ts passes the real list. Must match DASH_SLOTS in
    // server/src/config.ts.
    private ecuVarsConfig: Array<string> = [
        'speed', 'rpm', 'waterTemp', 'voltage', 'throttle', 'load',
        'boostAbs', 'boostTarget', 'baro', 'lambda', 'egt', 'iat',
        'timing', 'knock1', 'knock4', 'knock2', 'knock3', 'injTime',
        'wastegate', 'maf',
    ];
    private serverData: Float32Array;
    private reconnectTimeout: number = 1000;
    private maxTimeout: number = 10000;
    private backoff: number = 1.5;
    private shouldReconnect: boolean = true;
    private receivedData: boolean = false;

    public dataUpdateCallback: (data: any) => void = (data: any) => {};
    public connectionStatusCallback: (status: boolean) => void = (status: boolean) => {};

    constructor(options: {
        dataUpdateCallback?: (data: any) => void;
        connectionStatusCallback?: (status: boolean) => void;
        ecuVarsConfig: Array<string>;
    }) {
        this.ecuVarsConfig = options.ecuVarsConfig || this.ecuVarsConfig;
        this.serverData = new Float32Array(this.ecuVarsConfig.length).fill(-1);

        this.dataUpdateCallback = options.dataUpdateCallback || this.dataUpdateCallback;
        this.connectionStatusCallback = options.connectionStatusCallback || this.connectionStatusCallback;

        this.connect();
    }

    private onOpen() {
        console.log('Connection opened');
        this.connectionStatusCallback(true);
        this.reconnectTimeout = 1000;
    }

    private onClose(event: CloseEvent) {
        this.connectionStatusCallback(false);
        this.serverData.fill(-1);
        this.receivedData = false;
        // console.log('Connection closed', event);

        if (this.shouldReconnect) {
            setTimeout(() => this.retryConnection(), this.reconnectTimeout);
            this.reconnectTimeout = Math.min(this.reconnectTimeout * this.backoff, this.maxTimeout);
        }
    }

    private onError(event: Event) {
        // console.error('Connection error', event);
        this.serverData.fill(-1);
        this.receivedData = false;
        this.connection.close(); // trigger onclose to retry
    }

    private onMessage(event: MessageEvent) {
        const data = event.data;
        const values = new Float32Array(data);

        // Copy only what both sides agree on. Float32Array.set throws if the
        // source is longer than the destination, and one oversized message
        // would otherwise take out the handler for good.
        const count = Math.min(values.length, this.serverData.length);
        for (let i = 0; i < count; i++) {
            this.serverData[i] = values[i];
        }

        this.receivedData = count > 0;
        this.dataUpdateCallback(this.serverData);
    }

    private connect() {
        this.connection = new WebSocket(`ws://${location.hostname || 'localhost'}:8113`);
        this.connection.binaryType = "arraybuffer";
        this.connection.onmessage = this.onMessage.bind(this);
        this.connection.onopen = this.onOpen.bind(this);
        this.connection.onclose = this.onClose.bind(this);
        this.connection.onerror = this.onError.bind(this);
    }

    private retryConnection() {
        // onClose already waited for the backoff - waiting again here doubled
        // every reconnect delay.
        this.connect();
    }

    /** Index of a named value, or -1 if this dash does not receive it. */
    private valueOf(name: string): number {
        const index = this.ecuVarsConfig.indexOf(name);
        return index === -1 ? -1 : this.serverData[index];
    }

    get isConnected() {
        return this.connection.readyState === WebSocket.OPEN;
    }

    get speed() {
        return this.valueOf('speed');
    }

    get rpm() {
        return this.valueOf('rpm');
    }

    get waterTemp() {
        return this.valueOf('waterTemp');
    }

    get voltage() {
        return this.valueOf('voltage');
    }

    get throttle() {
        return this.valueOf('throttle');
    }

    /** Measured lambda (lamsoni_w), not the target. 1.00 = stoichiometric. */
    get lambda() {
        return this.valueOf('lambda');
    }

    /**
     * Lambda expressed as an air-fuel ratio. Derived here rather than on the
     * bridge: lambda is what the ECU measures and is fuel-independent, so the
     * link stays honest and only the display picks a fuel.
     */
    get afr() {
        const lambda = this.lambda;
        return lambda < 0 ? -1 : lambda * STOICH_AFR;
    }

    /** Exhaust gas temperature from the sensor (tats_w), degrees C. */
    get egt() {
        return this.valueOf('egt');
    }

    get load() { return this.valueOf('load'); }
    get iat() { return this.valueOf('iat'); }
    get timing() { return this.valueOf('timing'); }
    get injTime() { return this.valueOf('injTime'); }
    get wastegate() { return this.valueOf('wastegate'); }
    get maf() { return this.valueOf('maf'); }
    get boostTarget() { return this.valueOf('boostTarget'); }

    /**
     * Gauge boost in bar. The ECU reports absolute pressures, so ambient has to
     * come off or the gauge would read ~1 bar sitting in the driveway.
     */
    get boost() {
        const absolute = this.valueOf('boostAbs');
        const ambient = this.valueOf('baro');
        if (absolute < 0 || ambient < 0) return -1;
        return (absolute - ambient) / 1000;
    }

    /**
     * Worst knock retard across the four cylinders, as a positive number of
     * degrees. The ECU stores these with a negative scaling factor, so retard
     * arrives negative and the worst case is the minimum.
     */
    get knock() {
        const perCylinder = [
            this.valueOf('knock1'),
            this.valueOf('knock2'),
            this.valueOf('knock3'),
            this.valueOf('knock4'),
        ];
        if (perCylinder.some((value) => value === -1)) return 0;
        return Math.max(0, -Math.min(...perCylinder));
    }

    /**
     * True once a sample has actually arrived. This used to test
     * `serverData[0] !== -1`, which read whichever value happened to be first
     * and, while speed was stubbed out, could never become true honestly.
     */
    get hasData() {
        return this.receivedData;
    }
}
