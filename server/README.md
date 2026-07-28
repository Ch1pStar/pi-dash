# pi-dash bridge

Turns ME7.5 fast-logging frames from the Pico into the `Float32Array` the
dashboard already expects, and serves the dashboard alongside it.

```
Pico ──uart0 921600──> RPi 5 ──┐  serialport
   COBS+CRC frames             │  → proto decode → .ecu scaling → Float32Array
                               └──> ws://localhost:8113 ──> Chromium + Pixi
```

The browser contract was not invented here: `src/DataClient.ts` in the dashboard
already connects to `ws://localhost:8113`, sets `binaryType = "arraybuffer"` and
does `serverData.set(new Float32Array(data))`. This server satisfies that.

## Quick start (no hardware)

```bash
npm install
npm run gen:sweep     # writes data/sweep.bin
npm run dev           # replays it on a loop
```

`--no-init` skips the ECU startup sequence, `--rate <ms>` sets the sample interval
(default 33ms = 30Hz; see the sample rate budget in ../CLAUDE.md).

Then open <http://localhost:8113> — the built dashboard is served from the same
port as the WebSocket, so there is one address and no CORS.

Requires **Node >= 22.18**: these are `.ts` files run directly by Node's type
stripping, with no build step. That is also why the code avoids `enum` and
constructor parameter properties — neither is erasable. `npm run typecheck`
enforces it via `erasableSyntaxOnly`.

## With hardware

```bash
npm run serial        # /dev/ttyAMA0, the Pi's GPIO UART
npm run usb           # /dev/ttyACM0, e.g. a USB-TTL adapter on GP0/GP1
```

Wiring: Pico GP0 (TX) → Pi GPIO15/RXD (pin 10), Pico GP1 (RX) → Pi GPIO14/TXD
(pin 8), common ground. Both are 3.3V, so no level shifting.

On the Pi, set `enable_uart=1` in `/boot/firmware/config.txt` and turn **off**
the serial *login shell* (`raspi-config` → Interface → Serial), or getty will
hold the port against you. Confirm the device name on a Pi 5 — the GPIO PL011
and the dedicated debug connector are different devices.

The Pico's own USB comes up as a **text console**, not this protocol — but it can
carry frames on request, which is how the bench setup runs (2026-07-28):

```bash
npm run usb        # node src/index.ts --usb /dev/ttyACM0
```

`--usb` differs from `--serial` only in that it first types `console` then
`link-usb` at the Pico, moving the host link onto the USB CDC port and muting
the console that shares it. Sending both words reaches the same state whether
the Pico was left on the console or still framing from a previous run, which
matters because restarting the bridge is the common case. On shutdown the bridge
types `console` again, so plugging a terminal in afterwards gives a console
rather than an apparently dead device.

`--serial /dev/ttyAMA0` is still the wired path (Pico GP0/GP1 to the Pi's
GPIO14/15) for a permanent install; it needs no handover, since uart0 carries
frames from boot.

## Layout

| File | Does |
|------|------|
| `src/proto.ts` | COBS + CRC16 framing. A port of the firmware's `src/host/proto.c` |
| `src/ecu.ts` | `.ecu` characteristics parser, raw ↔ physical conversion |
| `src/sample.ts` | SAMPLE payload → physical values → the dash's `Float32Array` |
| `src/sources.ts` | Serial port or capture replay; both emit raw bytes |
| `src/commands.ts` | Commands to the Pico; opcodes mirror the firmware's `CommandId` |
| `src/control.ts` | The service screen's request/response channel, and its replay-mode mock |
| `src/dtc.ts` | Fault codes out of a 0x18 reply. A port of the firmware's own tables |
| `src/slots.ts` | What each `Float32Array` slot is — names, units, decimals — sent in `hello` |
| `src/index.ts` | Bridge, WebSocket server, static file serving, ECU startup sequence |
| `src/tools/gen-sweep.ts` | Writes `data/sweep.bin` |
| `src/tools/verify.ts` | Everything below |
| `src/tools/probe.ts` | Consumes the socket like the browser does, without a browser |

## Variables

`src/config.ts` holds two lists. `LOGGED_VARS` is what the Pico is asked to log,
in order — the sample payload packs values in exactly that order. `SLOT_SOURCE`
maps them onto the floats the dashboard reads by index.

| Slot | Index | ECU variable | Scaling |
|------|-------|--------------|---------|
| speed | 0 | `vfzg` | 1.25 km/h per bit |
| rpm | 1 | `nmot` | 40 rpm per bit |
| waterTemp | 2 | `tmot` | 0.75 °C per bit, −48 offset |
| voltage | 3 | `ub` | 0.0704 V per bit |
| throttle | 4 | `wped` | 0.392157 % per bit |
| lambda | 5 | `lamsoni_w` | 0.000244141 per bit, 2 bytes |
| egt | 6 | `tats_w` | 0.0195312 °C per bit, −50 offset, 2 bytes |

`plsol` (desired boost) is logged but has no slot yet — the dashboard has a
turbo icon waiting for it.

The firmware's variable list is host-settable, and the bridge sets it: on a serial
connection it runs connect → install handler → `CMD_SET_LOG_VARS` → start stream,
in that order (the install sets the firmware's *default* list as its last step, so
the list we want has to go after it). `gen:sweep` prints the address bytes it
sends. The `.ecu` file is vendored in `ecu/`; override with `ECU_FILE`.

## Verification

```bash
npm run verify
```

112 checks, none of which need hardware:

- **Framing against the firmware itself.** `test/vectors.json` is generated by
  `test/vectorgen.c`, which links the firmware's real `proto.c`. If this port
  drifts from the C encoder, the vectors stop matching. Regenerate with
  `gcc -I <firmware>/src/host -o vectorgen test/vectorgen.c <firmware>/src/host/proto.c`.
- **Corruption handling** — a flipped bit is rejected and the stream recovers.
- **Scaling against the bench.** The real ECU returned `00 B6 00 5E 5B` for
  nmot/ub/wped/plsol/tmot on 2026-07-26, with the battery matching the bench
  supply and coolant matching room temperature. Those bytes are asserted to
  produce 0 rpm, 12.81 V, 0 %, 940 mbar, 20.25 °C.
- **The sweep** — every channel traverses its range, sequence numbers have no
  gaps, and the peaks land where the generator aimed.
- **A real 8-variable capture.** The exact `CMD_SET_LOG_VARS` payload this bridge
  builds was sent to the bench ECU through the firmware console; it answered with
  the 10 bytes the widths predicted, and all eight values are asserted. That
  capture is also what settles 2-byte endianness: lambda's `08 10` little-endian
  is 1.0020, big-endian it would be 0.504.
- **Fault-code decoding** against a 0x18 reply carrying the bench ECU's own six
  codes: the J2012 letter, the descriptions, the status bits, and the guard that
  keeps a truncated reply from being read past its end.
- **Slot metadata** — one entry per dash slot, in order, each naming the `.ecu`
  variable it came from, with sensible decimals derived from the scaling factor.

The sample framing was also checked against real captures in
`me7log/ecu_files/many_logs.txt`: a bare request is `01 b7 b8` and a reply is
`[len][f7][data...][checksum]` with the checksum being the low byte of the sum
of every preceding byte — verified by hand on a 20-byte response.

## Known gaps

- **The UART round-trip is unproven.** Nothing has been wired to GP0/GP1 yet, so
  framing is verified only in software, on both sides.
- **The startup sequence has never run against a Pico.** The payload it sends was
  accepted by the real ECU via the firmware console, but the sequencing, its
  timeouts and its failure handling are unexercised. `--no-init` disables it.
- No recording mode: replay exists, but nothing writes captures yet.
- **No service request has ever reached an ECU.** The service screen has only
  ever talked to `MockControl`. What is untested is `control.ts`'s reply
  matching against real traffic — whether 0x18 and 0x1A still answer once the
  fast-logging handler's service table is live, and whether requesting while
  streaming interleaves cleanly.
