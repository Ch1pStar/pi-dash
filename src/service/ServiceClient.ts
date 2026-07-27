import { DataClient } from '../DataClient';

/**
 * The request/response half of the bridge link.
 *
 * Everything the service screen does that is not "watch the sample stream" goes
 * through here: read fault codes, clear them, read the ECU id, bring a session
 * up. The messages are JSON text on the same socket the samples arrive on (see
 * DataClient), so there is one connection, one reconnect policy and one address.
 *
 * The bridge answers each request with its `id`, so several may be outstanding;
 * it serialises them on its side because a KWP reply cannot be matched to its
 * request by content. See server/src/control.ts.
 */

export interface ServiceResponse {
    ok: boolean;
    error?: string;
    /** Operation-specific payload - see server/src/control.ts for the shapes. */
    data?: any;
}

/** Long enough for anything short of a 5-baud init or a handler install. */
const DEFAULT_TIMEOUT_MS = 20000;

interface Pending {
    resolve: (response: ServiceResponse) => void;
    timer: number;
}

export class ServiceClient {
    private data: DataClient;
    private nextId: number = 1;
    private pending: Map<number, Pending> = new Map();

    // A rolling window of what the Pico has said, kept here rather than in a
    // page so it survives navigating away and back - the interesting lines
    // usually arrive while you are looking at a different screen.
    private logLines: string[] = [];
    private logRevision: number = 0;

    /** Log lines the Pico emitted, forwarded by the bridge. */
    public logCallback: (line: string) => void = () => {};
    /** Link events (link lost, operation ok/failed) from the Pico. */
    public eventCallback: (event: { code: number; detail: number; name: string }) => void = () => {};
    /** The bridge's hello, which is also how a reconnect announces itself. */
    public helloCallback: () => void = () => {};

    constructor(data: DataClient) {
        this.data = data;
        data.controlMessageCallback = (message) => this.onMessage(message);
    }

    private onMessage(message: any) {
        switch (message?.t) {
            case 'res': {
                const pending = this.pending.get(message.id);
                if (!pending) return; // already timed out
                clearTimeout(pending.timer);
                this.pending.delete(message.id);
                pending.resolve({ ok: !!message.ok, error: message.error, data: message.data });
                break;
            }
            case 'log':
                this.appendLog(message.line);
                this.logCallback(message.line);
                break;
            case 'event':
                this.appendLog(`[event] ${message.name}`);
                this.eventCallback(message);
                break;
            case 'hello':
                this.helloCallback();
                break;
            default:
                break;
        }
    }

    /**
     * Never rejects: a failure is a result with `ok: false` and a message fit to
     * show on screen. A service screen that throws is a service screen that goes
     * blank in a car park.
     */
    request(op: string, args: Record<string, unknown> = {}, timeoutMs = DEFAULT_TIMEOUT_MS):
        Promise<ServiceResponse> {
        const id = this.nextId++;

        if (!this.data.send({ t: 'req', id, op, args })) {
            return Promise.resolve({ ok: false, error: 'no connection to the bridge' });
        }

        return new Promise((resolve) => {
            const timer = window.setTimeout(() => {
                this.pending.delete(id);
                resolve({ ok: false, error: `${op}: the bridge did not answer` });
            }, timeoutMs);
            this.pending.set(id, { resolve, timer });
        });
    }

    private appendLog(line: string): void {
        this.logLines.push(line);
        if (this.logLines.length > 200) this.logLines.shift();
        this.logRevision++;
    }

    /** Note lines the screen produced itself, so one pane tells the whole story. */
    note(line: string): void {
        this.appendLog(line);
    }

    get logs(): readonly string[] {
        return this.logLines;
    }

    /** Bumped on every new line, so a page can poll instead of subscribing. */
    get logsRevision(): number {
        return this.logRevision;
    }

    /** True when the bridge is answering with canned data (replay mode). */
    get isMock(): boolean {
        return this.data.bridgeInfo?.mock ?? false;
    }
}
