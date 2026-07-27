import { Assets, Container, Sprite, Text } from "pixi.js";
import { DashComponent, DashComponentOptions } from "./DashComponent";

type SpeedoOptions = DashComponentOptions & {
    maxSpeed: number;
}

export class Speedo extends DashComponent {
    private maxSpeed: number = 250;
    private speedText: Text = new Text({
        text: '0',
        style: {
            fontFamily: "LCD AT&T Phone Time/Date",
            fontSize: 92,
            fill: "#fdfed5",
            letterSpacing: 12,
            leading: 8,
            align: "right",
            padding: 10,
        }
    });


    public setActive(isActive: boolean) {
        super.setActive(isActive);
        this.tint = isActive ? 0xffffff : 0x333333;

        if(!isActive) {
            this.setSpeed(0);
        }
    }

    public async init() {
        const bgTexture = await Assets.load("assets/images/speed_bg.png");
        const kmphTexture = await Assets.load("assets/images/kmph.png");
        const bgImage = new Sprite(bgTexture);
        const kmphImage = new Sprite(kmphTexture);

        bgImage.position.set(44, 9);
        kmphImage.position.set(220, 67);
        kmphImage.scale.set(1.571, 1.571);

        this.speedText.position.set(203.2, 12);
        this.speedText.anchor.x = 1;

        this.addChild(bgImage, kmphImage, this.speedText);
        this.position.set(451, 135);
    }

    public setSpeed(speed: number) {
        speed = Math.min(speed, this.maxSpeed);
        // Round before display: real speed arrives as a float (vfzg is
        // 1.25 km/h per bit, so 221.25 is an ordinary value) and toString() on
        // that renders "221.25" - six glyphs spilling out of a three-digit
        // field. DigitsField already rounds; the speedo was the one that did not.
        this.speedText.text = Math.round(speed).toString();
    }

    public getSpeed() {
        return parseInt(this.speedText.text);
    }
}