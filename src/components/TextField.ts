import { Assets, Container, Sprite, Text, Graphics } from "pixi.js";
import { DashComponent, DashComponentOptions } from "./DashComponent";

type TextFieldOptions = DashComponentOptions & {
    text?: string;
    icon?: string;
}

export class TextField extends DashComponent {
    protected bg: Graphics = new Graphics();
    protected text: Text = new Text({
        text: '0',
        style: {
            fontFamily: "LCD AT&T Phone Time/Date",
            fontSize: 50,
            // fill: "#fdfed5",
            fill: "#999999",
            letterSpacing: 5,
            leading: 5,
            align: "right",
            padding: 10,
        }
    });

    private bgColor: number = 0x666666;

    constructor(options: TextFieldOptions) {
        super(options);
    }

    public async init({bgWidth, bgHeight}: {bgWidth: number, bgHeight: number}) {
        const bg = this.bg;
        const text = this.text;

        this.bgColor = this.config.bgColors.inactive;
        this.drawBg(bgWidth, bgHeight);

        const bgBounds = bg.getLocalBounds();

        text.position.x = bgBounds.right - 5;
        text.position.y = 2;
        text.anchor.x = 1;

        this.addChild(bg, text);        
    }

    public setActive(isActive: boolean): void {
        super.setActive(isActive);

        const bgColor = isActive ? this.config.bgColors.active : this.config.bgColors.inactive;
        const textColor = isActive ? this.config.textColors.active : this.config.textColors.inactive;
        
        if(bgColor !== this.bgColor) {
            this.bgColor = bgColor;
            this.drawBg(this.bg.width, this.bg.height);
        }

        if(textColor !== this.text.style.fill) {
            this.text.style.fill = textColor;
        }
    }

    private drawBg(bgWidth: number, bgHeight: number) {
        const bg = this.bg;

        bg.roundRect(0, 0, bgWidth, bgHeight, 8);
        bg.fill({ color: this.bgColor });

        bg.cacheAsTexture(true);
    }
}