import { Dash } from "./Dash";
import { PeakHold, RateLimited, Smoothed } from "../Smoothing";
import { Assets, Container, Sprite, Text } from "pixi.js";
import {
    RPM,
    Speedo,
    VerticalGauge,
    DigitsField,
    StatusField,
    ClockField,
    ButtonSwitch
} from "../components";

export class DigiFiz extends Dash {
    private bg: Container = new Container();
    private rpm: RPM = new RPM({
        maxRpm: 7000,
    });
    private speedo: Speedo = new Speedo();
    private waterTempGauge: VerticalGauge = new VerticalGauge({
        value: {
            min: 50,
            max: 120,
        },
        label: 'water temp',
        icon: 'assets/images/water_temp_icon.png',
    });
    private voltageGauge: VerticalGauge = new VerticalGauge({
        value: {
            min: 11,
            max: 18,
        },
        label: 'voltage',
        icon: 'assets/images/battery_icon.png',
    });
    private throttleGauge: VerticalGauge = new VerticalGauge({
        value: {
            min: 0,
            max: 100,
        },
        label: 'throttle',
        icon: 'assets/images/accel_pedal_icon.png',
    });

    private waterTempDigits: DigitsField = new DigitsField({
        value: 0,
        digits: 3,
        label: 'water temp digits',
        icon: 'assets/images/water_temp_icon.png',
    });

    private voltageDigits: DigitsField = new DigitsField({
        value: 11,
        digits: 2,
        label: 'voltage digits',
        icon: 'assets/images/battery_icon.png',
    });

    private throttleDigits: DigitsField = new DigitsField({
        value: 0,
        digits: 3,
        label: 'throttle digits',
        icon: 'assets/images/accel_pedal_icon.png',
    });

    // AFR and EGT sit on a second row in the empty space below the gauges.
    // The ECU measures lambda (lamsoni_w, the actual value rather than a
    // target); DataClient converts it to an air-fuel ratio for display. One
    // decimal is the convention - 14.7 stoichiometric, ~11.5 under full boost.
    private afrDigits: DigitsField = new DigitsField({
        value: 14.7,
        digits: 4,
        decimals: 1,
        label: 'afr digits',
    });

    private egtDigits: DigitsField = new DigitsField({
        value: 0,
        digits: 4,
        label: 'egt digits',
    });

    // Gauge boost in bar, so it reads 0.00 sitting still rather than the ~1 bar
    // absolute the ECU actually reports.
    private boostDigits: DigitsField = new DigitsField({
        value: 0,
        digits: 4,
        decimals: 2,
        label: 'boost digits',
    });

    private iatDigits: DigitsField = new DigitsField({
        value: 0,
        digits: 3,
        label: 'iat digits',
    });

    // Worst cylinder's knock retard, shown positive. Non-zero here is the one
    // number on this dash that means "lift off".
    private knockDigits: DigitsField = new DigitsField({
        value: 0,
        digits: 4,
        decimals: 1,
        label: 'knock digits',
    });

    private afrLabel: Text = this.makeLabel('AFR');
    private egtLabel: Text = this.makeLabel('EGT °C');
    private boostLabel: Text = this.makeLabel('BOOST BAR');
    private iatLabel: Text = this.makeLabel('IAT °C');
    private knockLabel: Text = this.makeLabel('KNOCK °');

    private connStatus: StatusField = new StatusField({
        label: 'ECU',
        icon: 'assets/images/ecu_icon.png',
    });

    private clock: ClockField = new ClockField({
        label: 'clock',
        icon: 'assets/images/clock_icon.png',
    });

    // Latest values from the ECU. The dash stores targets and advances toward
    // them in update(), so the ~30Hz sample stream never dictates how the
    // widgets move at 60fps.
    private targets = {
        speed: 0, rpm: 0, waterTemp: 0, voltage: 0, throttle: 0,
        afr: 0, egt: 0, boost: 0, iat: 0, knock: 0,
    };

    // Time constants near the sample interval: enough to hide the steps,
    // little enough that a needle does not visibly lag the car.
    private readonly filters = {
        speed: new Smoothed(50),
        rpm: new Smoothed(50),
        throttle: new Smoothed(50),
        boost: new Smoothed(50),
        // Coolant and battery move slowly; a longer constant costs nothing.
        waterTemp: new Smoothed(250),
        voltage: new Smoothed(250),

        // Numeric fields update 5x a second. Faster is simply unreadable.
        waterTempDigits: new RateLimited(200),
        voltageDigits: new RateLimited(200),
        throttleDigits: new RateLimited(200),
        afr: new RateLimited(200),
        egt: new RateLimited(200),
        boostDigits: new RateLimited(200),
        iat: new RateLimited(200),

        // Knock is the exception: latch the worst value and hold it, because a
        // single sample of retard is exactly the event worth seeing.
        knock: new PeakHold(2000),
    };

    private waterTempContainer: Container = new Container();
    private voltageContainer: Container = new Container();
    private throttleContainer: Container = new Container();

    // The existing fields are identified by position and icon alone, which is
    // fine when you know the layout. These two are new and easy to confuse with
    // each other, so they get text labels.
    private makeLabel(text: string): Text {
        return new Text({
            text,
            style: {
                // Deliberately not the LCD font: it is a 7-segment face with no
                // real M or T, so "LAMBDA" came out as "LAñbdA".
                fontFamily: "Arial, Helvetica, sans-serif",
                fontSize: 18,
                fill: "#999999",
                letterSpacing: 3,
                padding: 4,
            },
        });
    }

    async init() {
        const topGaugesOffset = 75;
        const digitsFieldsOffset = 184;
        const digitsRowY = topGaugesOffset + digitsFieldsOffset;
        await new Promise(resolve => setTimeout(resolve, 500));

        this.initBg();
        this.rpm.init();
        this.speedo.init();
        this.waterTempGauge.init();
        this.voltageGauge.init();
        this.throttleGauge.init();

        this.waterTempDigits.init();
        this.waterTempDigits.y = digitsFieldsOffset;

        this.voltageDigits.init();
        this.voltageDigits.y = digitsFieldsOffset;
        this.voltageDigits.x = 10;

        this.throttleDigits.init();
        this.throttleDigits.y = digitsFieldsOffset;

        this.connStatus.init();
        this.connStatus.position.set(100, digitsRowY);
        this.connStatus.setValue(false);

        this.clock.init();
        this.clock.position.set(400, digitsRowY);
        this.clock.setValue(Date.now());
        setInterval(() => {
            this.clock.setValue(Date.now());
        }, 1000);

        this.throttleContainer.position.set(770, topGaugesOffset);
        this.voltageContainer.position.set(860, topGaugesOffset);
        this.waterTempContainer.position.set(950, topGaugesOffset);

        this.waterTempContainer.label = 'water temp';
        this.voltageContainer.label = 'voltage';
        this.throttleContainer.label = 'throttle';

        this.waterTempContainer.addChild(this.waterTempGauge, this.waterTempDigits);
        this.voltageContainer.addChild(this.voltageGauge, this.voltageDigits);
        this.throttleContainer.addChild(this.throttleGauge, this.throttleDigits);

        // Second row, in the empty band under the gauges.
        const extraRowY = digitsRowY + 78;

        // Five readouts across the width, spaced to stay on the dash background
        // rather than spilling onto the black below it.
        const extraColumns = [100, 285, 470, 655, 840];
        const extraFields: Array<[DigitsField, Text]> = [
            [this.afrDigits, this.afrLabel],
            [this.egtDigits, this.egtLabel],
            [this.boostDigits, this.boostLabel],
            [this.iatDigits, this.iatLabel],
            [this.knockDigits, this.knockLabel],
        ];
        extraFields.forEach(([field, label], i) => {
            field.init();
            field.position.set(extraColumns[i], extraRowY);
            label.position.set(extraColumns[i], extraRowY - 24);
        });

        this.addChild(
            this.rpm,
            this.speedo,
            this.waterTempContainer,
            this.voltageContainer,
            this.throttleContainer,
            this.connStatus,
            this.clock,
            this.afrLabel,
            this.afrDigits,
            this.egtLabel,
            this.egtDigits,
            this.boostLabel,
            this.boostDigits,
            this.iatLabel,
            this.iatDigits,
            this.knockLabel,
            this.knockDigits,
        );
    }

    public setActive(isActive: boolean) {
        // Drop the filter state with the link; otherwise a needle keeps easing
        // toward a value that is no longer being reported.
        if (!isActive) {
            for (const filter of Object.values(this.filters)) filter.reset();
        }

        this.rpm.setActive(isActive);
        this.speedo.setActive(isActive);

        this.throttleGauge.setActive(isActive);
        this.voltageGauge.setActive(isActive);
        this.waterTempGauge.setActive(isActive);

        this.waterTempDigits.setActive(isActive);
        this.voltageDigits.setActive(isActive);
        this.throttleDigits.setActive(isActive);
        this.afrDigits.setActive(isActive);
        this.egtDigits.setActive(isActive);
        this.boostDigits.setActive(isActive);
        this.iatDigits.setActive(isActive);
        this.knockDigits.setActive(isActive);
        this.clock.setActive(isActive);
        this.connStatus.setActive(isActive);
    }

    // The set* methods record what the ECU last reported. update() is what
    // actually moves anything.
    public setSpeed(speed: number) {
        this.targets.speed = speed;
    }

    public setRpm(rpm: number) {
        this.targets.rpm = rpm;
    }

    /** Advance every filter and push the result to the widgets. Call per frame. */
    public update(deltaMs: number) {
        const t = this.targets;
        const f = this.filters;

        this.speedo.setSpeed(f.speed.update(t.speed, deltaMs));
        this.rpm.setRpm(f.rpm.update(t.rpm, deltaMs));

        // Gauges and digits get different treatment from the same value: one
        // wants smooth motion, the other wants to be readable.
        this.waterTempGauge.setValue(f.waterTemp.update(t.waterTemp, deltaMs));
        this.waterTempDigits.setValue(f.waterTempDigits.update(t.waterTemp, deltaMs));

        this.voltageGauge.setValue(f.voltage.update(t.voltage, deltaMs));
        this.voltageDigits.setValue(f.voltageDigits.update(t.voltage, deltaMs));

        this.throttleGauge.setValue(f.throttle.update(t.throttle, deltaMs));
        this.throttleDigits.setValue(f.throttleDigits.update(t.throttle, deltaMs));

        this.afrDigits.setValue(f.afr.update(t.afr, deltaMs));
        this.egtDigits.setValue(f.egt.update(t.egt, deltaMs));
        this.iatDigits.setValue(f.iat.update(t.iat, deltaMs));
        this.boostDigits.setValue(f.boostDigits.update(t.boost, deltaMs));
        this.knockDigits.setValue(f.knock.update(t.knock, deltaMs));
    }

    public setConnStatus(status: boolean) {
        this.connStatus.setValue(status);
    }
    
    public setWaterTemp(temp: number) {
        this.targets.waterTemp = temp;
    }

    public setVoltage(voltage: number) {
        this.targets.voltage = voltage;
    }

    public setThrottle(throttle: number) {
        this.targets.throttle = throttle;
    }

    public setAfr(afr: number) {
        this.targets.afr = afr;
    }

    public setEgt(egt: number) {
        this.targets.egt = egt;
    }

    public setBoost(bar: number) {
        this.targets.boost = bar;
    }

    public setIat(temp: number) {
        this.targets.iat = temp;
    }

    public setKnock(degrees: number) {
        this.targets.knock = degrees;
    }

    private async initBg() {
        this.addChild(this.bg);

        const bgtexture = await Assets.load("assets/images/dash_bg.png");
        const logoTexture = await Assets.load("assets/images/dash_logo.png");
        const logo = new Sprite(logoTexture);
        const bgImage = new Sprite(bgtexture);

        bgImage.scale.set(1/(bgImage.width/this.config.screen.width));
        logo.position.set(30, 28);
        logo.scale.set(1.848, 1.848);

        this.bg.label = 'bg';
        this.bg.addChild(bgImage);
        this.bg.addChild(logo);

    }
}
