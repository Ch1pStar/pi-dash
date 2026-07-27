import { Assets, Container, Sprite, Graphics } from "pixi.js";
import { DashComponent, DashComponentOptions } from "./DashComponent";

type RPMOptions = DashComponentOptions & {
    maxRpm: number;
}

export class RPM extends DashComponent {
    private rpmProgressMask: Graphics = new Graphics();
    private rpmValue: number = 0;
    private maxRpm: number = 0;

    constructor(options: RPMOptions) {
        super(options);
        this.maxRpm = options.maxRpm;
    }

    public setRpm(rpm: number = this.rpmValue) {
        rpm = Math.min(rpm, this.maxRpm);
        this.rpmValue = rpm;
        this.rpmProgressMask.scale.x = this.rpmValue / this.maxRpm;
    }

    public async init() {
        const rpmBgTexture = await Assets.load("assets/images/rpm_bg.png");
        const rpmProgressTexture = await Assets.load("assets/images/rpm_progress.png");
        const rpmBgImage = new Sprite(rpmBgTexture);
        const rpmProgress = new Sprite(rpmProgressTexture);
        const rpmProgressMask = this.rpmProgressMask;

        rpmProgressMask.rect(0,0, rpmProgress.width, rpmProgress.height);
        rpmProgressMask.fill({ color: 0x000000 });
        rpmProgressMask.position.set(8, 37);

        rpmProgress.mask = rpmProgressMask;

        rpmBgImage.position.set(8, 37);
        rpmProgress.position.set(8, 37);

        this.label = 'rpm';
        this.position.set(163, 41);
        this.addChild(rpmBgImage, rpmProgress, rpmProgressMask);

        this.setRpm();
    }

    public setActive(isActive: boolean) {
        super.setActive(isActive);
        this.tint = isActive ? 0xffffff : 0x333333;

        if(!isActive) {
            this.setRpm(0);
        }
    }

    public setValue(value: number): void {
        this.setRpm(value);
    }

    public getValue(): number {
        return this.rpmValue;
    }
}
