
/**
 * Stoichiometric air-fuel ratio, used to turn lambda into AFR.
 *
 * 14.7:1 is petrol. Change it for another fuel - E85 is about 9.77:1, E10 about
 * 14.1:1 - or the AFR readout will be wrong even though lambda is right. Lambda
 * itself is fuel-independent, which is why the link carries lambda and only the
 * display converts.
 */
export const STOICH_AFR = 14.7;

/** One Float32Array slot, as the bridge describes it in its hello message. */
export interface SlotInfo {
    slot: string;
    source: string;
    label: string;
    unit: string;
    comment: string;
    size: number;
    decimals: number;
}

export interface BridgeInfo {
    mock: boolean;
    source: string;
    ecuFile: string;
    rateMs: number;
    slots: SlotInfo[];
}

/**
 * Receives dash data from the bridge (see server/) over a WebSocket.
 *
 * The wire format is one binary message per sample: a Float32Array with one
 * entry per name in `ecuVarsConfig`, in that order. The server derives its
 * layout from the same list (server/src/config.ts, DASH_SLOTS), so the two must
 * agree - which is why the getters below look their index up by name instead of
 * hardcoding it.
 *
 * The same socket also carries JSON *text* messages in both directions - the
 * service screen's request/response channel, plus the bridge's own hello, log
 * and event lines. Binary stays sample data and nothing else, so the two never
 * have to be told apart by inspecting content.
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

    /** What the bridge said about itself, once its hello has arrived. */
    private bridge: BridgeInfo | null = null;
    private fallbackSlots: SlotInfo[] | null = null;
    private samplesReceived: number = 0;

    public dataUpdateCallback: (data: any) => void = (data: any) => {};
    public connectionStatusCallback: (status: boolean) => void = (status: boolean) => {};
    /** Every JSON message from the bridge, hello included. */
    public controlMessageCallback: (message: any) => void = (message: any) => {};

    constructor(options: {
        dataUpdateCallback?: (data: any) => void;
        connectionStatusCallback?: (status: boolean) => void;
        controlMessageCallback?: (message: any) => void;
        ecuVarsConfig: Array<string>;
    }) {
        this.ecuVarsConfig = options.ecuVarsConfig || this.ecuVarsConfig;
        this.serverData = new Float32Array(this.ecuVarsConfig.length).fill(-1);

        this.dataUpdateCallback = options.dataUpdateCallback || this.dataUpdateCallback;
        this.connectionStatusCallback = options.connectionStatusCallback || this.connectionStatusCallback;
        this.controlMessageCallback = options.controlMessageCallback || this.controlMessageCallback;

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

        // Text is the control channel, never sample data. Handling it here
        // rather than in the binary path matters: `new Float32Array("...")`
        // yields an empty array, which would look exactly like a lost stream and
        // blank the dash.
        if (typeof data === 'string') {
            this.onControlMessage(data);
            return;
        }

        const values = new Float32Array(data);

        // The bridge may carry slots this dash has no name for (cpuLoad was one
        // for a while). Keep them: the service screen shows every channel, and
        // dropping them here would be silent.
        if (values.length > this.serverData.length) {
            const grown = new Float32Array(values.length).fill(-1);
            grown.set(this.serverData, 0);
            this.serverData = grown;
        }

        // Copy only what both sides agree on. Float32Array.set throws if the
        // source is longer than the destination, and one oversized message
        // would otherwise take out the handler for good.
        const count = Math.min(values.length, this.serverData.length);
        for (let i = 0; i < count; i++) {
            this.serverData[i] = values[i];
        }

        this.receivedData = count > 0;
        this.samplesReceived++;
        this.dataUpdateCallback(this.serverData);
    }

    private onControlMessage(text: string) {
        let message: any;
        try {
            message = JSON.parse(text);
        } catch {
            console.warn('bridge sent unparseable text', text);
            return;
        }

        if (message?.t === 'hello') this.bridge = message as BridgeInfo;
        this.controlMessageCallback(message);
    }

    /** Send a JSON message to the bridge. False if the socket is not open. */
    public send(message: object): boolean {
        if (!this.isConnected) return false;
        this.connection.send(JSON.stringify(message));
        return true;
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

    /** The latest sample, verbatim. Read alongside `slots` for what each is. */
    get values(): Float32Array {
        return this.serverData;
    }

    /**
     * What every slot in `values` is, from the bridge's hello. Before that
     * arrives (or against an older bridge) it falls back to the names this dash
     * was constructed with, which have no units to offer.
     */
    get slots(): SlotInfo[] {
        if (this.bridge) return this.bridge.slots;

        // Memoised: callers compare by identity to detect a layout change, so
        // handing back a fresh array each frame would look like constant churn.
        if (!this.fallbackSlots) {
            this.fallbackSlots = this.ecuVarsConfig.map((slot) => ({
                slot,
                source: slot,
                label: slot,
                unit: '',
                comment: '',
                size: 0,
                decimals: 1,
            }));
        }
        return this.fallbackSlots;
    }

    get bridgeInfo(): BridgeInfo | null {
        return this.bridge;
    }

    get sampleCount(): number {
        return this.samplesReceived;
    }
}
