# pi-dash

A digital instrument cluster for a VW/Audi 1.8T with a Bosch ME7.5 ECU, in the
style of the VW DigiFiz. TypeScript + PixiJS v8, rendered by Chromium on a
Raspberry Pi 5 driving an HDMI screen, fed live ECU data.

Two halves live here:

- **`src/`** — the dashboard itself (PIXI, browser).
- **`server/`** — the bridge: ECU frames in, dashboard data out. Has its own
  [README](server/README.md) with operational detail.

**Status (2026-07-27): works end to end on replayed data.** The dashboard renders live
gauges from the bridge, verified in a real browser: speed, RPM, coolant, voltage, throttle,
AFR, EGT, boost, IAT and knock. 21 variables are logged at 30Hz.

**The one link never exercised is the physical wire between the Pico and the Pi.** Framing
is proven on both sides in software; no byte has crossed GP0/GP1. See
[Verified vs not](#verified-vs-not).

## The wider system

Three sibling checkouts under `side-projects/`, each with a distinct job:

| Project | Role |
|---------|------|
| `k_line_kwp` | RP2040 (Pico) firmware. Talks KWP2000 over K-line, injects a fast-logging handler into ECU RAM, streams samples. **Read its `CLAUDE.md` before touching the protocol.** |
| `me7log` | Older JS implementation, kept as reference for how the ECU was originally driven. The `.ecu` file it owns is now **vendored into `server/ecu/`**, so this checkout is not required at runtime. |
| `pi-dash` | This. Bridge + dashboard. |

```
ECU ──K-line 10400──> Pico ──uart0 921600──> RPi 5 ─────────> Chromium
  ME7.5, 1.8T          KWP2000 +              server/:          src/:
                       fast-log handler       COBS decode       PIXI dash
                                              .ecu scaling      60fps
                                              → Float32Array
                                              → WebSocket :8113
```

The split is deliberate: **the Pico stays a dumb pipe.** It frames raw ECU bytes
and knows nothing about what they mean. All decoding, scaling and presentation
live on this side, because this is the side that has the `.ecu` file.

## The contract between server and frontend

This is the single most important thing to understand, and the easiest to break.

The bridge sends **one binary WebSocket message per sample**: a `Float32Array`
with one entry per dash slot, in a fixed order. The browser reads it by index.

The order is declared in **two places that must agree**:

- `server/src/config.ts` → `DASH_SLOTS`
- `src/App.ts` → the `ecuVarsConfig` array passed to `DataClient`

The list is 20 entries, 1:1 with `LOGGED_VARS`. Highlights and traps:

| Slot | ECU variable | Note |
|------|--------------|------|
| `rpm` | `nmot_w` | 2B, 0.25 rpm/bit. The 1-byte `nmot` is 40 rpm/bit and visibly steps |
| `boostAbs` | `pvdkds_w` | **Absolute.** Gauge boost = `boostAbs − baro`, derived in the frontend |
| `baro` | `pu_w` | Ambient, only there to make gauge boost possible |
| `boostTarget` | `plsol` | What the ECU *wants*; compare against `boostAbs` |
| `lambda` | `lamsoni_w` | Measured, **not** a target. Displayed as AFR |
| `egt` | `tats_w` | Real sensor. `tabgm_w` is the model, for cars without one |
| `knock1..4` | `wkr_0..3` | **Negative scaling factor**, so retard arrives negative. Cylinder order is 1, 4, 2, 3 — not 1-4 |
| `timing` | `zwout` | Signed |
| `load` | `rl_w` | Relative charge, the ME7 measure of how hard it is working |
| `cpuLoad` | `perffilt_w` | **The ECU's own CPU utilisation.** Kept permanently: it is the live answer to whether logging is costing the ECU anything. ~60% idle, +3.7 points at full rate |

`lambda` is `lamsoni_w`, the *measured* value ("Lambda-Istwert"), not one of the
many lambda **targets** in the file — `lamfa_w`, `lamsbg_w` and friends are
setpoints and will mislead you. `egt` is `tats_w`, the real sensor; `tabgm_w` is
the ECU's *model* of exhaust temperature and is the one to use if no sensor is
fitted.

**The link carries lambda; the dashboard displays AFR.** `DataClient.afr`
multiplies by `STOICH_AFR` (14.7, petrol) and the dash shows that. The conversion
is deliberately frontend-only: lambda is what the ECU measures and is
fuel-independent, so the wire and the recorded captures stay valid whatever is in
the tank. Running E85? Change `STOICH_AFR` in `src/DataClient.ts` to ~9.77 —
nothing else moves. `DataClient.lambda` still returns the raw value.

`plsol` (desired boost, 10 mbar per bit) is logged and decoded but has no slot
yet. `assets/images/turbo_icon.png` is sitting unused, waiting for it.

The `.ecu` file lives in `server/ecu/` (override with the `ECU_FILE` env var).

`DataClient`'s getters look their index up **by name** from `ecuVarsConfig`
rather than hardcoding it, so a reordering mismatch degrades to a wrong-but-
consistent read rather than silently swapping gauges. Keep it that way.

## Running it

```bash
# frontend (once, or after changing src/)
npm install
npm run build          # ~85s. `npm start` watches, `npm run dev` is one-shot

# bridge
cd server
npm install
npm run gen:sweep      # writes data/sweep.bin
npm run dev            # replays it on a loop
```

Then open <http://localhost:8113>. The bridge serves the built dashboard from
the same port it opens the WebSocket on, so there is one address and no CORS.

Other bridge modes: `npm run serial` (Pi GPIO UART), `npm run usb` (USB-TTL
adapter), `npm run verify` (85 checks, no hardware), `node src/tools/probe.ts`
(consume the socket without a browser).

**Replay mode is the primary development path.** It needs no Pico, no ECU and no
car, and it replays at the capture's own recorded pace. Develop against it.

## Frontend structure

```
src/
  index.ts          Entry: loads CSS, constructs App
  App.ts            PIXI Application. Owns DataClient and the ticker that
                    pushes values into the dash every frame
  DataClient.ts     WebSocket client. Reconnects with backoff
  Smoothing.ts      Display filters: Smoothed / RateLimited / PeakHold
  config.ts         dashComponentsConfig (colours). See the trap below
  dash/
    Dash.ts         Base Container holding a screen-size config
    DigiFiz.ts      The layout: what gauge goes where, and the set* API
  components/       RPM, Speedo, VerticalGauge, DigitsField, TextField,
                    StatusField, ClockField, ButtonSwitch
  assets/           images, LCD font, (unused) sounds and spine animations
```

Data flows one way: `DataClient` accumulates the latest sample, `App`'s ticker
reads it every frame and calls `dash.setRpm(...)` and friends. The dash never
pulls; components never know about the network.

Design resolution is **1024×600**, set in `App.ts`. Gauge ranges are hardcoded
in `DigiFiz.ts`: RPM 0–7000, water temp 50–120 °C, voltage 11–18 V, throttle
0–100 %.

## Things that will bite you

- **Values arrive as floats.** `vfzg` is 1.25 km/h per bit, so 221.25 is an
  ordinary speed. Anything rendering *text* must round: `DigitsField` does, and
  `Speedo` had to be fixed after rendering `"221.25"` as six glyphs spilling out
  of a three-digit field. It went unnoticed for ages because speed was a
  hardcoded constant `99`.
- **`config.ts`'s `ecuVarsConfig` object is dead.** Nothing imports it. The live
  list is the array literal in `App.ts`. Do not "fix" one to match the other
  without checking which is actually used.
- **Speedo clamps at 250 km/h**, hardcoded. `SpeedoOptions.maxSpeed` exists in
  the type but there is no constructor wiring it up.
- **spine and the sound files are declared but unused.** `@esotericsoftware/spine-*`
  is in `package.json` and `src/assets/animations/` exists, but nothing imports
  them. Do not assume animations are in play.
- **Data arrives at ~30 Hz, the dash renders at 60.** That gap is closed by
  `Smoothing.ts`, not by sampling faster. If a gauge looks stepped, tune the
  time constant; do not raise the sample rate.
- **`node_modules` may carry the wrong platform's rollup binary** if it was
  installed from Windows and is then used from WSL (or vice versa). The symptom
  is `MODULE_NOT_FOUND` for `@rollup/rollup-*`. A clean `npm install` on the
  platform you are building from fixes it.
- **`src/commands.ts` mirrors the firmware's `CommandId` enum by value, and nothing
  checks it.** Insert an entry mid-enum in `k_line_kwp/src/host/command.h` and every
  opcode after it shifts; the bridge then silently asks the Pico to do the wrong thing.
  This already happened once, when `CMD_DUMP_MEMORY` was added. If commands start
  misbehaving after a firmware change, check this first.
- **The `.ecu` file is a *logging* artifact.** It is ME7Info's pattern-match of a generic
  `me7_std.map` against the flash image, listing nameable measurement variables. Do not
  read it as a memory map — it says nothing about what else occupies ECU RAM.

## Sample rate budget

**~64 samples/s with 20 variables**, measured on the bench. Two firmware settings get it
there, and both were things this project had previously ruled out on bad evidence:

| K-line rate | Timing parameters | 20 variables |
|-------------|-------------------|--------------|
| 10400 | ISO defaults | ~10/s |
| 10400 | zeroed via 0x83 | 24.9/s |
| **57600** (`10 86 64`) | **zeroed** | **63.8/s** |

24 variables / 35-byte samples run at 57.7/s. The firmware caps the list at 32
(`ME7_MAX_LOG_VARS`); the old limit of 20 was the KWP short-frame header, now lifted by
extended-length transmit.

At 10400 with 5 variables it was 49.8/s, so the payload is what costs: above ~10 bytes each
byte is roughly a wire-time byte. At 57600 that cost drops by 5.5x, which is why 20
variables now fit comfortably.

Both settings live in the firmware (`me7_handler.c`) and need no help from this side. See
the firmware's `CLAUDE.md` — the ordering constraints on them are strict and non-obvious.

**The bridge defaults to 30Hz** (`--rate 33`). Do not raise it to chase smoothness — see
below. Spend headroom on more channels instead; 64/s is already past what a 60fps dashboard
can show.

## Display filtering: why 30Hz looks like 60fps

Sampling faster is the wrong fix for stepped gauges. The ECU updates most variables on
10/20/100ms rasters, so a higher rate mostly re-reads bytes that have not changed, and it
costs ECU CPU. `src/Smoothing.ts` closes the gap on the display side instead, and
`DigiFiz.update(deltaMs)` applies it once per frame.

Three filters, because the widget types want opposite things:

| Filter | Used for | Why |
|--------|----------|-----|
| `Smoothed` (exponential, τ 50ms) | speedo, RPM, throttle, boost gauges | Continuous motion. τ near the sample interval hides the steps without the needle visibly lagging the car. Coolant and voltage use τ 250ms — they move slowly anyway |
| `RateLimited` (200ms) | every numeric field | Digits changing 30x a second cannot be read. Deliberately *not* smoothed: a rounded average of a moving value misleads in a way a slightly stale exact reading does not |
| `PeakHold` (2s) | knock retard | The one channel where a single sample matters. Smoothing or rate-limiting would hide a 2° spike lasting one sample, which is precisely the event worth seeing |

All three are driven by elapsed milliseconds, not frame counts, so a dropped frame does not
change how fast anything moves. The dash stores *targets* in `set*()` and only moves in
`update()`, so the sample stream never dictates rendering.

Filters reset on `setActive(false)` — otherwise a needle keeps easing toward a value that
is no longer being reported.

## Verified vs not

Verified, and re-checkable with `cd server && npm run verify` (85 checks):

- **Framing** against vectors emitted by the *firmware's own* `proto.c`
  (`server/test/vectorgen.c` links the real C source). If the TypeScript port
  drifts from the C encoder, this fails.
- **Corruption handling** — a flipped bit is rejected, the stream resynchronises.
- **Scaling** against real bench captures: the ECU returned `00 B6 00 5E 5B` for
  nmot/ub/wped/plsol/tmot with the battery matching the bench supply and coolant
  matching room temperature; those bytes must yield 0 rpm, 12.81 V, 0 %,
  940 mbar, 20.25 °C.
- **Sample framing** against real serial captures in
  `me7log/ecu_files/many_logs.txt` — a bare request is `01 b7 b8`, a reply is
  `[len][f7][data…][checksum]`, checksum being the low byte of the sum of all
  preceding bytes.
- **End to end**: replay → bridge → WebSocket → browser, confirmed by
  screenshots of the gauges tracking a sweep, with a clean console.
- **The logged variable list, against the real ECU.** The exact
  `CMD_SET_LOG_VARS` payload this bridge generates was sent to the bench ECU via
  the firmware console:

  ```
  set-vars:38485400f89a380a3238099138099d3809f6781b2c784b12
  me7: 8 variable(s), 10 byte sample
  read-log -> 00 00 5B B6 00 5E 08 10 00 E8
  ```

  The ECU accepted it and returned exactly the 10 bytes the widths predicted.
  Every value decodes correctly, and this is what **settles 2-byte endianness
  with real data**: lambda's `08 10` little-endian is 0x1008 → 1.0020, exactly
  what a stationary engine reports. Big-endian it would read 0.504. That capture
  is pinned in `verify.ts`.

**Not verified:**

- **The Pico↔Pi UART has never carried a byte.** Nothing has been wired to
  GP0/GP1. Both ends' framing is proven in software only.
- **The bridge's startup sequence has never run against a Pico.** The commands
  it sends are checked byte-for-byte against a known-good list, and the list
  itself was accepted by the real ECU (below), but the sequencing, its timeouts
  and its reaction to failures are unexercised.

## Next steps

1. **Wire it.** Pico GP0 (TX) → Pi GPIO15/RXD (pin 10), Pico GP1 (RX) → Pi
   GPIO14/TXD (pin 8), common ground. Both 3.3 V, no level shifting. Or use a
   USB-TTL adapter on GP0/GP1 to develop from a PC. This closes the one
   unverified link.
2. **Run the startup sequence against real hardware.** `src/commands.ts` and
   `runStartup()` in `index.ts` already do connect → install handler → set
   variables → start streaming, driven by what the Pico reports rather than by
   fixed sleeps. It has never run against a Pico. `--no-init` disables it.
3. **Boost gauge** for `plsol`; the icon is already there.
4. **Recording mode** — replay exists, but nothing writes captures yet. Recording
   real drives would make the replay library genuinely useful.
5. **Kiosk deployment** — systemd units for the bridge and Chromium (`cage` or
   `--kiosk`), plus `enable_uart=1` and disabling the serial *login shell* on the
   Pi, or getty will hold the port. Check `chrome://gpu` shows hardware
   acceleration; software rasterisation makes PIXI feel bad on a Pi.
6. **Boost as a gauge, not just digits.** `plsol` (target) alongside `pvdkds_w` (actual)
   on one bar would show boost control working or not at a glance.

## Why PixiJS

Considered and rejected: Qt/QML, LVGL, Flutter. The workload is 2D gauges at
60 fps fed by ~20 values/s — four orders of magnitude below anything that
stresses a renderer — and a working PIXI dashboard with assets already existed.
The real cost of the browser is boot time (~5–10 s to first paint) and RAM (a
few hundred MB) against LVGL's ~1 s and ~30 MB. That matters only if instant-on
at ignition is a requirement; it is not, and keeping the Pi in standby sidesteps
it. Do not rewrite the renderer without a reason that specific.
