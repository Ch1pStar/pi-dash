import { Assets, Container, Graphics, Sprite, TilingSprite } from "pixi.js";
import { DashComponent, DashComponentOptions } from "./DashComponent";

type VerticalGaugeOptions = DashComponentOptions & {
    value: {
        min: number;
        max: number;
    },
    icon: string;
}

export class VerticalGauge extends DashComponent {
    private progressImage: TilingSprite = new TilingSprite();
    private startingProgress: number = 5;
    private maxProgressHeight: number = 95;
    
    private value: {
        min: number;
        max: number;
    } = { min: 0, max: 0 };
    private icon: string = '';

    constructor(options: VerticalGaugeOptions) {
        super(options);
        this.value = options.value;
        this.icon = options.icon;
    }

    public async init() {
        await this.setupBase();
    }

    public setValue(value: number) {
        value = Math.min(value, this.value.max);
        value = Math.max(value, this.value.min);

        const progressHeight = Math.trunc((value - this.value.min) / (this.value.max - this.value.min) * this.maxProgressHeight);

        if(progressHeight === this.progressImage.height) {
            return;
        }

        this.progressImage.height = progressHeight;
    }

    public setActive(isActive: boolean) {
        super.setActive(isActive);
        this.tint = isActive ? 0xffffff : 0x333333;

        if(!isActive) {
            this.setValue(this.value.min);
        }
    }

    private async setupBase() {
        const bgTexture = await Assets.load("assets/images/vert_gauge_bg.png");
        const bgImage = new Sprite(bgTexture);
        const progressTexture = await Assets.load("assets/images/vert_gauge_fill.png");
        const iconTexture = await Assets.load(this.icon);
        const iconImage = new Sprite(iconTexture);

        bgImage.position.set(34, 41);
        this.progressImage.position.set(34, 138);
        this.progressImage.texture = progressTexture;
        this.progressImage.anchor.y = 1;
        this.progressImage.width = 16;
        this.progressImage.height = this.startingProgress;

        iconImage.position.set(0, 110);

        this.addChild(bgImage, this.progressImage, iconImage);
    }
    
}

