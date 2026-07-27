import { Graphics, Container } from "pixi.js";
import { DashComponent } from "./DashComponent";


export class ButtonSwitch extends DashComponent {
    private bg: Graphics = new Graphics();
    private button: Graphics = new Graphics();

    public async init() {
        const bg = this.bg;
        const button = this.button;
        const bgWidth = 90;
        const bgHeight = 44;

        button.roundRect(5, 5, bgWidth-10, bgHeight-10, 8);
        button.fill({ color: 0xfdfed5 });

        bg.roundRect(0, 0, bgWidth, bgHeight, 8);
        bg.fill({ color: 0x03A050 });

        this.addChild(bg, button);
    }

}