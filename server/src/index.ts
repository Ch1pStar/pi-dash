// Bridge: Pico frames in, Float32Array dash frames out over WebSocket.
//
//   usage: node src/index.ts [--replay <file>] [--serial <dev>] [--usb <dev>]
//                            [--loop] [--speed N]
//
// Defaults to replaying data/sweep.bin on a loop, so `npm run dev` gives a
// moving dashboard with no hardware attached.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

import {
    ALL_VARS,
    DEFAULT_REPLAY,
    DIST_DIR,
    ECU_FILE,
    HEALTH_VARS,
    LOGGED_VARS,
    PORT,
    SERIAL_BAUD,
} from './config.ts';
import { loadEcuFile, type EcuVariable } from './ecu.ts';
import { describeSlots } from './slots.ts';
import { ProtoDecoder, ProtoType, type ProtoFrame } from './proto.ts';
import { SampleDecoder, toDashFrame } from './sample.ts';
import { ReplaySource, SerialSource, type Source } from './sources.ts';
import { commands, CommandName, CommandStatus, EventCode } from './commands.ts';
import { MockControl, PicoControl, SERVICE_OPS, type ServiceBackend } from './control.ts';
import { readSystemInfo } from './system.ts';

interface Options {
    replay: string | null;
    serial: string | null;
    /** The port is the Pico's own USB, which starts up as a text console. */
    usb: boolean;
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
        usb: false,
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
            case '--usb': options.serial = argv[++i]; options.usb = true; break;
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Move the Pico's USB port from its text console onto the binary host link.
 *
 * The port comes up as a console, so the first thing sent has to be a typed
 * line, not a frame. "console" first, then "link-usb": that reaches the same
 * end state whether the Pico was left in console mode or still framing from a
 * previous run, which matters because restarting the bridge is the single most
 * common thing anyone does here. In console mode the word "console" is merely
 * an unknown command; in link mode it is the escape back.
 */
async function switchPicoToUsbLink(port: SerialSource): Promise<void> {
    console.log('[usb]    switching the Pico USB port to host-link frames');
    const line = (text: string) => port.write(new TextEncoder().encode(`\n${text}\n`));

    line('console');
    await sleep(150);
    line('link-usb');
    await sleep(250);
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

    // no-store, because the kiosk browser keeps a persistent profile and will
    // otherwise serve a cached bundle after a rebuild. The symptom is nasty to
    // diagnose: the dashboard renders normally from the old JS while some newer
    // part of the page is quietly missing - a service menu with no tiles in it,
    // in the case that cost an hour here (2026-07-28). Nothing is gained by
    // caching a few hundred KB served over loopback.
    response.writeHead(200, {
        'Content-Type': MIME[extname(path)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store, must-revalidate',
    });
    createReadStream(path).pipe(response);
}

async function main() {
    const options = parseArgs(process.argv.slice(2));

    const ecu = loadEcuFile(ECU_FILE);

    // Two layouts, chosen per frame by payload length rather than by tracking
    // which set we last asked for. Switching sets is a KWP round trip, so there
    // is always a window where samples in the old layout are still arriving;
    // keying off a flag would decode those against the wrong layout and produce
    // plausible garbage. The two sizes differ, so the bytes identify themselves.
    const samples = new SampleDecoder(ecu, LOGGED_VARS);
    const healthSamples = new SampleDecoder(ecu, ALL_VARS);
    const decoderFor = (payload: Uint8Array) =>
        payload.length - 6 === healthSamples.sampleSize ? healthSamples : samples;

    if (samples.sampleSize === healthSamples.sampleSize) {
        throw new Error('dash and health layouts are the same size; they cannot be told apart');
    }

    console.log(`[ecu]    ${ecu.size} variables from ${ECU_FILE}`);
    console.log(`[ecu]    sample is ${samples.sampleSize} bytes` +
        `, ${healthSamples.sampleSize} bytes with health channels`);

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

    // Which set the ECU was last told to log. Tracked only so the extra channels
    // can be given back when nobody is watching - the decoder never consults it,
    // because it reads the layout out of each frame's length instead.
    let healthVarsActive = false;

    const setLoggedVars = (port: SerialSource, on: boolean) => {
        const layout = (on ? ALL_VARS : LOGGED_VARS).map((name) => ecu.get(name)!);
        console.log(`[service] health-vars ${on ? 'on' : 'off'} (${layout.length} variables)`);
        port.write(commands.setLogVars(layout));
        healthVarsActive = on;
        return layout;
    };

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

            // Handled here rather than by a backend: it reads this machine, not
            // the ECU, so it must answer for real even in replay mode - and it
            // must not be logged as a "(mock)" service call, which would be the
            // wrong thing to tell someone reading a temperature.
            // Also answered here rather than by a backend: it needs the .ecu
            // file to turn names into addresses, and the serial source to send
            // on, neither of which control.ts has.
            if (request.op === 'health-vars') {
                if (!(source instanceof SerialSource)) {
                    // Replay has already been told what to log, permanently.
                    respond({ ok: false, error: 'no Pico: cannot change the logged variables' });
                    return;
                }

                const layout = setLoggedVars(source, Boolean(request.args?.on));

                // Deliberately not waiting for the ECU to confirm. The decoder
                // picks its layout from each frame's length, so the screen works
                // correctly from whichever sample arrives next either way, and a
                // health page that hangs on a slow ECU would be worse than one
                // that fills in a moment later.
                respond({ ok: true, data: { count: layout.length } });
                return;
            }

            if (request.op === 'system-info') {
                try {
                    respond({ ok: true, data: readSystemInfo() });
                } catch (error) {
                    respond({ ok: false, error: (error as Error).message });
                }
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

            // The health screen gives its extra channels back when you leave it,
            // but only if the browser lives long enough to say so. A kiosk that
            // is killed, reloaded or crashed while that screen is open would
            // otherwise leave the ECU logging 31 variables forever, quietly
            // costing sample rate with nothing on screen to explain it. Nobody
            // watching means nobody needs them.
            if (clients === 0 && healthVarsActive && source instanceof SerialSource) {
                console.log('[service] last client gone, releasing the health channels');
                setLoggedVars(source, false);
            }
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
                    const sample = decoderFor(frame.data).decode(frame.data);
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
    if (source instanceof SerialSource) {
        const layout = LOGGED_VARS.map((name) => ecu.get(name)!);
        (async () => {
            if (options.usb) await switchPicoToUsbLink(source);
            if (options.init) await runStartup(source, layout, options.rate, wait);
        })().catch((error: Error) => {
            console.error(`[init]   ${error.message}`);
        });
    }

    const shutdown = async () => {
        // Ctrl-C must always end the process, even if the orderly path below
        // stalls. Closing the serial fd can block on a read already in flight in
        // libuv's threadpool, and a bridge that prints its summary, releases the
        // port and then sits there forever is worse than an abrupt exit: the next
        // run looks fine while a stale process still owns the socket.
        // unref'd so it never keeps an otherwise-finished process alive.
        setTimeout(() => process.exit(0), 1000).unref();

        console.log(`\n[bridge] ${delivered} samples delivered, ` +
            `${decoder.stats.crcErrors} CRC errors, ${decoder.stats.shortFrames} short frames`);

        // Leave the port as we found it, so plugging a terminal in after a run
        // gives a console rather than an apparently dead device.
        if (options.usb && source instanceof SerialSource) {
            source.write(new TextEncoder().encode('\nconsole\n'));
            await sleep(100);
        }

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
