// Bridge: Pico frames in, Float32Array dash frames out over WebSocket.
//
//   usage: node src/index.ts [--replay <file>] [--serial <dev>] [--loop] [--speed N]
//
// Defaults to replaying data/sweep.bin on a loop, so `npm run dev` gives a
// moving dashboard with no hardware attached.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

import { DEFAULT_REPLAY, DIST_DIR, ECU_FILE, LOGGED_VARS, PORT, SERIAL_BAUD } from './config.ts';
import { loadEcuFile, type EcuVariable } from './ecu.ts';
import { describeSlots } from './slots.ts';
import { ProtoDecoder, ProtoType, type ProtoFrame } from './proto.ts';
import { SampleDecoder, toDashFrame } from './sample.ts';
import { ReplaySource, SerialSource, type Source } from './sources.ts';
import { commands, CommandName, CommandStatus, EventCode } from './commands.ts';
import { MockControl, PicoControl, SERVICE_OPS, type ServiceBackend } from './control.ts';

interface Options {
    replay: string | null;
    serial: string | null;
    loop: boolean;
    speed: number;
    quiet: boolean;
    init: boolean;
    rate: number;
}

function parseArgs(argv: string[]): Options {
    const options: Options = {
        replay: null,
        serial: null,
        loop: false,
        speed: 1,
        quiet: false,
        init: true,
        // 30Hz. Faster mostly re-reads ECU variables that have not changed
        // (10/20/100ms rasters) and costs ECU CPU; the dashboard covers the gap
        // between samples by interpolating, not by asking more often.
        rate: 33,
    };

    for (let i = 0; i < argv.length; i++) {
        switch (argv[i]) {
            case '--replay': options.replay = argv[++i]; break;
            case '--serial': options.serial = argv[++i]; break;
            case '--loop': options.loop = true; break;
            case '--speed': options.speed = Number(argv[++i]); break;
            case '--quiet': options.quiet = true; break;
            case '--no-init': options.init = false; break;
            case '--rate': options.rate = Number(argv[++i]); break;
            default:
                console.error(`unknown argument: ${argv[i]}`);
                process.exit(1);
        }
    }

    if (!options.replay && !options.serial) {
        options.replay = DEFAULT_REPLAY;
        options.loop = true;
    }
    return options;
}

/**
 * Bring the ECU up and tell it what to log.
 *
 * Order matters: installing the handler sets the firmware's *default* variable
 * list as its last step, so the list we actually want has to be sent after the
 * install, not before.
 *
 * Waits are driven by what the Pico reports rather than by fixed sleeps, but a
 * timeout is not treated as fatal: not every firmware command acknowledges, and
 * pressing on gives a far more useful log than bailing out would.
 */
async function runStartup(
    port: SerialSource,
    layout: EcuVariable[],
    rateMs: number,
    wait: (match: (frame: ProtoFrame) => boolean, ms: number, what: string) => Promise<boolean>,
): Promise<void> {
    const operationOk = (frame: ProtoFrame) =>
        frame.type === ProtoType.Event && frame.data[0] === EventCode.OperationOk;
    const logMatching = (pattern: RegExp) => (frame: ProtoFrame) =>
        frame.type === ProtoType.Log &&
        pattern.test(Buffer.from(frame.data).toString('latin1'));

    console.log('[init]   connecting to the ECU (5-baud init, takes a few seconds)');
    port.write(commands.connect());
    if (!(await wait(operationOk, 25000, 'ECU connect'))) return;

    console.log('[init]   installing the fast-logging handler');
    port.write(commands.startLogging());
    if (!(await wait(logMatching(/handler ready/), 40000, 'handler install'))) return;

    const names = layout.map((variable) => variable.name).join(', ');
    console.log(`[init]   setting ${layout.length} logged variables: ${names}`);
    port.write(commands.setLogVars(layout));
    await wait(logMatching(/variable\(s\)/), 5000, 'variable list');

    console.log(`[init]   starting the stream at ${rateMs}ms`);
    port.write(commands.streamStart(rateMs));
    await wait(logMatching(/logger: streaming/), 5000, 'stream start');

    console.log('[init]   done');
}

const MIME: Record<string, string> = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.json': 'application/json',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.wav': 'audio/wav',
};

// The dashboard is served from the same port it opens its WebSocket on, so
// there is only one address to remember and no CORS to think about.
function serveStatic(url: string, response: import('node:http').ServerResponse): void {
    const requested = url === '/' ? '/index.html' : url.split('?')[0];

    // The dashboard has no favicon and does not want one; answering 204 keeps
    // the browser console clean, which matters when the console is the only
    // debugging surface you have in a car.
    if (requested === '/favicon.ico') {
        response.writeHead(204).end();
        return;
    }

    const path = join(DIST_DIR, normalize(requested).replace(/^(\.\.[/\\])+/, ''));

    if (!existsSync(path) || !statSync(path).isFile()) {
        response.writeHead(404).end('not found');
        return;
    }

    response.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' });
    createReadStream(path).pipe(response);
}

async function main() {
    const options = parseArgs(process.argv.slice(2));

    const ecu = loadEcuFile(ECU_FILE);
    const samples = new SampleDecoder(ecu);
    console.log(`[ecu]    ${ecu.size} variables from ${ECU_FILE}`);
    console.log(`[ecu]    sample is ${samples.sampleSize} bytes`);

    const source: Source = options.serial
        ? new SerialSource(options.serial, SERIAL_BAUD)
        : new ReplaySource(options.replay!, { loop: options.loop, speed: options.speed });

    // Diagnostic requests from the service screen. With a capture there is
    // nothing to ask, so canned answers keep that screen developable - see
    // control.ts.
    const control: ServiceBackend = source instanceof SerialSource
        ? new PicoControl(source)
        : new MockControl();

    const http = createServer((request, response) => serveStatic(request.url ?? '/', response));
    const wss = new WebSocketServer({ server: http });

    const slots = describeSlots(ecu);

    let clients = 0;
    wss.on('connection', (socket) => {
        clients++;
        console.log(`[ws]     client connected (${clients})`);

        // The sample stream stays pure binary; everything else on this socket is
        // JSON text, which is what lets one connection carry both without a
        // length field or a second port.
        socket.send(JSON.stringify({
            t: 'hello',
            mock: control.mock,
            source: source.description,
            ecuFile: ECU_FILE,
            rateMs: options.rate,
            slots,
        }));

        socket.on('message', (raw, isBinary) => {
            if (isBinary) return;

            let request: any;
            try {
                request = JSON.parse(raw.toString());
            } catch {
                return;
            }
            if (request?.t !== 'req' || typeof request.op !== 'string') return;

            const respond = (payload: Record<string, unknown>) => {
                if (socket.readyState === WebSocket.OPEN) {
                    socket.send(JSON.stringify({ t: 'res', id: request.id, op: request.op, ...payload }));
                }
            };

            if (!(SERVICE_OPS as readonly string[]).includes(request.op)) {
                respond({ ok: false, error: `unknown service operation "${request.op}"` });
                return;
            }

            console.log(`[service] ${request.op}${control.mock ? ' (mock)' : ''}`);
            control.run(request.op, request.args ?? {}).then(
                (result) => {
                    console.log(`[service] ${request.op}: ${result.ok ? 'ok' : `FAILED - ${result.error}`}`);
                    respond(result as unknown as Record<string, unknown>);
                },
                (error: Error) => {
                    console.error(`[service] ${request.op}: ${error.message}`);
                    respond({ ok: false, error: error.message });
                },
            );
        });

        socket.on('close', () => {
            clients--;
            console.log(`[ws]     client disconnected (${clients})`);
        });
    });

    const broadcast = (frame: Float32Array) => {
        const payload = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
        for (const client of wss.clients) {
            if (client.readyState === WebSocket.OPEN) client.send(payload);
        }
    };

    /** Out-of-band text for the service screen's console. Never sample data. */
    const broadcastJson = (message: Record<string, unknown>) => {
        const text = JSON.stringify(message);
        for (const client of wss.clients) {
            if (client.readyState === WebSocket.OPEN) client.send(text);
        }
    };

    const decoder = new ProtoDecoder();
    let delivered = 0;
    let lastReport = Date.now();

    // Anything waiting on a particular frame from the Pico. Kept as a list so
    // the startup sequence can be driven by what actually arrives.
    const waiters: Array<{ match: (frame: ProtoFrame) => boolean; done: (ok: boolean) => void }> = [];

    const wait = (match: (frame: ProtoFrame) => boolean, ms: number, what: string) =>
        new Promise<boolean>((resolve) => {
            const waiter = {
                match,
                done: (ok: boolean) => {
                    clearTimeout(timer);
                    const index = waiters.indexOf(waiter);
                    if (index >= 0) waiters.splice(index, 1);
                    if (!ok) console.warn(`[init]   timed out waiting for ${what}`);
                    resolve(ok);
                },
            };
            const timer = setTimeout(() => waiter.done(false), ms);
            waiters.push(waiter);
        });

    source.start((bytes) => {
        for (const frame of decoder.push(bytes)) {
            for (const waiter of [...waiters]) {
                if (waiter.match(frame)) waiter.done(true);
            }
            control.onFrame(frame);

            switch (frame.type) {
                case ProtoType.Sample: {
                    const sample = samples.decode(frame.data);
                    if (!sample) break;

                    broadcast(toDashFrame(sample));
                    delivered++;

                    if (!options.quiet && Date.now() - lastReport >= 1000) {
                        const shown = Object.entries(sample.values)
                            .map(([name, value]) => `${name}=${value.toFixed(1)}`)
                            .join(' ');
                        console.log(`[sample] #${sample.seq} ${shown}`);
                        lastReport = Date.now();
                    }
                    break;
                }

                case ProtoType.Log: {
                    const line = Buffer.from(frame.data).toString('latin1');
                    console.log(`[pico]   ${line}`);
                    broadcastJson({ t: 'log', line });
                    break;
                }

                case ProtoType.Event: {
                    const code = frame.data[0];
                    const detail = frame.data[1] ?? 0;
                    const name =
                        code === EventCode.LinkLost ? 'link lost'
                        : code === EventCode.OperationOk ? 'operation ok'
                        : code === EventCode.OperationFailed ? 'operation FAILED'
                        : `unknown (0x${code.toString(16)})`;
                    console.log(`[event]  ${name}${detail ? ` (0x${detail.toString(16)})` : ''}`);
                    broadcastJson({ t: 'event', code, detail, name });
                    break;
                }

                case ProtoType.Ack: {
                    // Receipt for a command frame: [CommandId][CommandStatus].
                    const name = CommandName[frame.data[0]] ?? `0x${frame.data[0].toString(16)}`;
                    const status = CommandStatus[frame.data[1]] ?? `0x${frame.data[1].toString(16)}`;
                    console.log(`[ack]    ${name}: ${status}`);
                    break;
                }

                default:
                    break;
            }
        }
    });

    http.listen(PORT, () => {
        console.log(`[source] ${source.description}`);
        console.log(`[http]   dashboard on http://localhost:${PORT}`);
        console.log(`[ws]     data on ws://localhost:${PORT}`);
    });

    // Only with a real Pico on the other end: a capture cannot be told what to
    // log, and has already been told.
    if (source instanceof SerialSource && options.init) {
        const layout = LOGGED_VARS.map((name) => ecu.get(name)!);
        runStartup(source, layout, options.rate, wait).catch((error) => {
            console.error(`[init]   ${error.message}`);
        });
    }

    const shutdown = async () => {
        console.log(`\n[bridge] ${delivered} samples delivered, ` +
            `${decoder.stats.crcErrors} CRC errors, ${decoder.stats.shortFrames} short frames`);
        await source.stop();
        wss.close();
        http.close();
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
