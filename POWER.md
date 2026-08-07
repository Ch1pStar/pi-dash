# Power plan

How the dash gets its 12 V and turns it into a Pi, a screen and a Pico that
survive a car.

**Status (2026-07-30): this is a plan. Nothing here has been built or measured.**
Every number below is either a datasheet figure, a published measurement, or
arithmetic — none of it is a reading taken from this installation. The bench test
in [Before it touches the Pi](#before-it-touches-the-pi) is what turns it into
fact, and the LTC3780's crank behaviour in particular is an assumption until step
3 of that test says otherwise.

## What has to be powered

| Load | Draw at 5 V | Source |
|------|-------------|--------|
| **Raspberry Pi 5** | ~0.45–0.6 A idle (~3 W), up to ~1.8 A (~8.8 W) at full tilt | published measurements |
| **Waveshare 10.1" HDMI LCD (E)** | **0.75–0.9 A** (3.75–4.5 W) | Waveshare wiki |
| **Pico** | ~20–30 mA running, ~1.3 mA dormant | RP2040 figures |

Total **~2.7 A / 14 W at 5 V** worst case, which is **~1.5 A at 12 V** after
conversion losses. Nothing here is close to demanding; the difficulty is entirely
the environment it runs in.

The display is 1024×600, which is exactly the dash's design resolution
(`src/App.ts`), so nothing scales.

### The 5 A red herring

The Pi 5's official supply is 5.1 V/5 A, and that number misleads. The board
itself never needs it: 5 A exists so the Pi will grant a **1.6 A budget to USB
peripherals**. With any supply that cannot negotiate a 5 V/5 A PD contract — which
is every DC-DC module in this plan — the Pi caps USB at 600 mA and runs perfectly
otherwise. Our only USB peripheral is the display's touch controller at
~50–100 mA, well inside the cap.

## What the car does to a 12 V rail

Three events, and each one drives a different part of this design:

| Event | The rail does | Handled by |
|-------|---------------|------------|
| **Cranking** | dips to 6–9 V (worst case ~5 V) for 100–400 ms | LTC3780's 5 V minimum input, plus booting the Pi *after* the crank |
| **Load dump** | clamped to ~35–40 V on a modern alternator | TVS at the input |
| **Running** | 13.5–14.8 V, electrically noisy | bulk electrolytic, and the converters themselves |

## The architecture

```
                    ┌─ fuse 5A ─ TVS ─ 1000µF ─► LTC3780 ──► Pi 5    (GPIO pins 2/4/6/14)
12V PERMANENT ──────┤                             5.15V, rides the crank
                    └───────────────────────────► Pico VSYS  (via Schottky)

12V IGNITION ─────── fuse ─ 1000µF ─────────────► XY-3606 ──► display (its USB-A socket)
                                                  5.2V fixed, dies with the key

12V IGNITION ─── 100k/22k + clamp ──────────────► Pico ADC   (ignition sense)
Pico GPIO ─── NPN ──────────────────────────────► Pi J2      (1 pulse boot, 2 pulses shutdown)
Pi GPIO ──── 1k ────────────────────────────────► Pico GPIO  (Pi alive)
```

### Why two converters

Because the two loads want opposite things.

**The Pi must not lose power** — a hard cut mid-write is the one failure with
lasting consequences. It gets the LTC3780, a buck-boost that holds 5 V with the
input anywhere from 5 V to 32 V, so an ordinary crank dip never reaches it.

**The display may flicker all it likes.** A screen that blinks while the starter
turns is a non-event, so it gets the cheap fixed-output XY-3606 and no
ride-through at all.

Splitting them also sidesteps a sizing problem: the Pi's 1.8 A peak plus the
display's 0.9 A is 2.7 A, which is uncomfortably close to the 3 A that most cheap
single modules actually deliver.

### Why the display runs off *ignition-switched* 12 V

**This is the detail that would otherwise flatten the battery.** The Pi halts at
~3 mA, but the display has no idea the Pi is gone and would keep drawing its
900 mA off a permanently-powered converter — ~0.42 A at 12 V, ~10 Ah a day, flat
in about two days.

Feeding its converter from an ignition-switched source solves that with zero
components. The alternative, a P-channel high-side switch under Pico control,
buys one thing: the display can come up *after* the Pi has booted, hiding the
rainbow splash and the console scroll. Worth doing eventually, not worth doing
first.

Low-side switching is not an option — the display's ground is already bonded to
the Pi's through the HDMI shield and the touch USB.

## Bill of materials

### Input protection, per feed

| Item | Spec | Why this value |
|------|------|----------------|
| Inline fuse holder + fuse | **5 A** blade | Protects the *wire*, not the converters. Draw is ~1.5 A |
| TVS diode | **SMCJ18A** — 1500 W, 18 V standoff, ~29 V clamp | **The LTC3780's 32 V ceiling sets this**, not the XY-3606's 36 V. 18 V standoff clears the 14.8 V charging rail |
| Bulk electrolytic | **1000 µF / 50 V / 105 °C**, standard ESR | Damps the feed-wire LC. Deliberately *not* low-ESR — the resistance is what does the damping |

Order from the battery is **fuse → TVS → bulk cap → converter**, fuse first so a
shorted cap blows it rather than cooking the wire. Mount the TVS at the input
connector.

### Converters

| Item | Spec | Notes |
|------|------|-------|
| **LTC3780 module** | 5–32 V in, adjustable out, ~10 A | Set to **5.15 V**. Three trimpots — see the test procedure |
| **XY-3606 module** | 9–36 V in, **fixed 5.2 V**, 5–6 A | Nothing to adjust, which is the point |

### Control

| Item | Spec | Purpose |
|------|------|---------|
| 100 kΩ + 22 kΩ | 1 % | Ignition divider: 2.16 V at 12 V, 2.67 V at 14.8 V |
| BAT54 or 3.3 V zener + 100 nF | | Clamp and filter it. A 24 V jump-start would otherwise put 4.3 V on the pin |
| BC547 / 2N3904 + 1 kΩ | | NPN across J2. Emitter to the ground pad, collector to signal |
| 1 kΩ | | Series on the Pi → Pico "alive" line |
| Schottky (1N5819 or similar) | | Pico VSYS feed, so USB and the 5 V rail don't fight |

### Wire and connectors

| Run | Wire | Connector |
|-----|------|-----------|
| 12 V feed | **18 AWG** — ~0.19 V drop over 3 m at 1.5 A | ring/spade at the fuse box |
| LTC3780 → Pi | **22 AWG stranded silicone**, doubled | GPIO screw-terminal breakout, or 2.54 mm crimps in **multi-way** housings |
| XY-3606 → display | the supplied A-to-micro-B cable, kept short | the module's own USB-A socket |

Stranded, never solid — solid core work-hardens and cracks at the crimp under
vibration.

## Feeding the Pi through the GPIO header

5 V on **pins 2 and 4**, ground on **pins 6 and 14**. Two contacts per rail halves
the current per crimp, halves the drop, and means one bad crimp doesn't drop the
Pi. The 0.1″ posts are good for 4–6 A each; the crimp is always the weak link.

Voltage drop over a 30 cm run, there and back, at 2 A:

| Wire | Drop |
|------|------|
| 28 AWG (typical kit jumper) | **0.26 V** — this is why kit jumpers cause undervoltage warnings |
| 24 AWG | 0.10 V |
| **22 AWG** | 0.064 V |
| 20 AWG | 0.040 V |

**Anchor the cable within a few cm of the connector.** In a car, strain relief
matters more than gauge; the failure mode is a connector shaken loose, not a wire
that gets warm.

Feeding 5 V into the header bypasses the Pi's own input protection — there is no
polarity protection on those pins. Check twice, and keep the fuse upstream doing
its job.

## Ignition sensing and sequencing

The Pico already on the K-line does this; a second one is not needed. It has ~20
free GPIOs, a spare core, and it already shares both the 5 V rail and a ground
with the Pi. Firmware for it belongs in `k_line_kwp`, not here.

**Correction worth recording: `WAKE_ON_GPIO` does nothing on a Pi 5.** The J2
power button is the wake source. That turns out to be convenient — one short
press boots, **a double short press triggers a clean shutdown**, so a single
transistor across two pads gives both functions with no software on the Pi at
all.

The sequence:

1. **Ignition on.** Wait until the sensed voltage has been above ~12.5 V for 2 s —
   i.e. the crank is over — then pulse J2 once. **The Pi never experiences a
   crank**, which is what makes a cheap converter sufficient.
2. **Ignition off.** Hold for 10–15 min so fuel stops and short errands don't
   cycle anything, then double-pulse J2.
3. Watch the alive line drop, then optionally go dormant.

**Leave a physical button on J2 as well.** It costs nothing and it means a Pico
firmware bug never leaves you with a dash that won't start.

## Parasitic draw when parked

| | Draw |
|---|---|
| Pi halted with `POWER_OFF_ON_HALT=1` | ~3 mA |
| Pico dormant / running | ~1.3 mA / ~20 mA |
| LTC3780 quiescent | unmeasured — assume 5–15 mA |
| Display | **0 mA**, because its converter is on the ignition feed |

Call it **10–30 mA**. Fine for a car driven weekly; not fine for one left for a
month. If it's going to sit, pull the fuse.

## Software checklist

```
config.txt
    usb_max_current_enable=1              # GPIO-powered, so no PD contract
    video=HDMI-A-1:1024x600@60D           # or a Pi that boots with the display
                                          # dark comes up headless

rpi-eeprom-config --edit
    POWER_OFF_ON_HALT=1                   # halt draw down to single-digit mA

rootfs
    overlayfs, read-only                  # removes corruption from any hard cut
                                          # this plan fails to prevent

hardware
    fit the RTC coin cell                 # the dash shows a clock and there is
                                          # no NTP in a car
```

## Before it touches the Pi

The LTC3780 is the one part here that can destroy a Pi, and its crank performance
is the one assumption this whole plan rests on. Both are cheap to settle on a
bench supply with a dummy load (a 2.5 Ω 10 W resistor, or a 12 V bulb).

1. **Set the pots under load.** There are *three*. Set output to **5.15 V with the
   2 A load connected**, and set the current limit above 3 A or it will fold back.
   Then **lock the output pot** with nail varnish or hot glue.
2. **Sweep the input 8 → 16 V** and confirm the output holds.
3. **Prove the crank: drop the input to 6 V for ~300 ms at 2 A** and watch the
   output stay above 4.75 V. Module notes recommend "input above 10 V", meaning
   below that it is in boost mode with reduced capability — so this is a real
   question, not a formality.
4. **Confirm the XY-3606** sits at 5.1–5.2 V under 1 A, and does not overshoot
   unloaded.
5. **Only then** connect the Pi.

If step 3 disappoints, the fallback is a **supercapacitor UPS board** (5–24 V in,
5 V/3 A out, 25 F bank, ~€18–22). Its input range alone covers an ordinary crank
without touching the caps, and it carries a power-loss detect output that would
also give clean shutdown on a pulled fuse. It replaces the LTC3780 on the Pi
branch; the display arrangement is unchanged.

## Things that will bite you

- **Capacitors do not buy crank ride-through.** 1000 µF at the 12 V input holds
  the load for **3.5 ms**; 400 ms would need **~110,000 µF**, which is ten 10,000 µF
  cans and an inrush problem needing its own soft-start. Bulk capacitance is there
  to damp ringing, nothing more. Ride-through comes from input *range* (LTC3780)
  or from supercapacitors on the 5 V side, never from electrolytics.
- **The touch USB may back-feed the display** when its own supply is off. If it
  does, a Schottky in the touch 5 V line fixes it.
- **The display powering up after the Pi means a headless boot** unless the video
  mode is forced. Hence the `video=` line above.
- **One ground node.** Two converters, a Pi, a display and a Pico that also
  grounds to the car through the K-line. Star them, or converter switching noise
  ends up on the K-line.
- **Verify J2 on your actual board** before ordering a connector — it is a two-pad
  breakout beside the RTC battery connector and may need a header soldered on.
- **A-to-C cables cannot carry 5 A**, and it does not matter, because nothing here
  needs 5 A. What does matter is that thin USB cable is exactly how you produce an
  undervoltage warning from a supply measuring a healthy 5.2 V at its terminals.

## Sources

Datasheet and published figures behind the numbers above:

- [Waveshare 10.1inch HDMI LCD (E) user guide](https://spotpear.com/index/study/detail/id/180.html) — 5 V, 750–900 mA
- [Raspberry Pi power consumption, all models compared](https://raspberry.tips/en/raspberrypi-tutorials/raspberry-pi-power-consumption-update-2026-all-models-compared) — Pi 5 idle and load
- [LTC3780 module specification](https://handsontec.com/dataspecs/module/Power%20Supply/LTC3780%20Module.pdf) — 5–32 V in, three trimpots
- [XY-3606 specification](https://docs.cirkitdesigner.com/component/828303fa-72b5-4a78-b310-130a9235069b/step-down-xy-3606) — 9–36 V in, 5.2 V fixed
- [Powering a Raspberry Pi 5 in a vehicle](https://forums.raspberrypi.com/viewtopic.php?t=361432) — what has and hasn't worked for others
- [J2 connector for a remote power button](https://forums.raspberrypi.com/viewtopic.php?t=379359) and [Pi 5 built-in power switch](https://forums.raspberrypi.com/viewtopic.php?t=369603) — J2 behaviour, `WAKE_ON_GPIO` on Pi 5
- [TVS diodes and the automotive load dump standard — Littelfuse](https://www.littelfuse.com/assetdocs/littelfuse-tvs-diode-meet-automotive-load-dump-standard-application-note?assetguid=a53ad6b0-87f7-4ca3-a783-55133fc020dc)
- [SCap UPS Board wiki — Seengreat](https://seengreat.com/wiki/208/scap-ups-board) — the fallback part
