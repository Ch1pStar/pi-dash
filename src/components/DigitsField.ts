import { Assets, Container, Sprite, Text, Graphics } from "pixi.js";
import { TextField } from "./TextField";
import { DashComponentOptions } from "./DashComponent";

type DigitsFieldOptions = DashComponentOptions & {
    value: number;
    digits: number;
    /** Decimal places. Lambda needs 2; everything else reads better rounded. */
    decimals?: number;
    icon?: string;
}

export class DigitsField extends TextField {
    private digits: number = 0;
    private decimals: number = 0;
    private icon: string = '';

    constructor(options: DigitsFieldOptions) {
        super(options);
        this.digits = options.digits;
        this.decimals = options.decimals ?? this.decimals;
        this.icon = options.icon || this.icon;
    }

    public async init() {
        // Integer fields keep the original sizing so the existing layout is
        // untouched. A decimal field cannot use it: the estimate is digits x the
        // width of one glyph, which ignores letter spacing and the decimal
        // point, and "0.90" ended up wider than its own background. Measure the
        // widest string the field can actually hold instead.
        let bgWidth: number;
        if (this.decimals > 0) {
            const whole = Math.max(1, this.digits - this.decimals - 1);
            const widest = `${'8'.repeat(whole)}.${'8'.repeat(this.decimals)}`;
            const previous = this.text.text;
            this.text.text = widest;
            bgWidth = this.text.width + 10;
            this.text.text = previous;
        } else {
            bgWidth = this.digits * this.text.width + 5;
        }

        const bgHeight = this.text.height + 10;

        await super.init({bgWidth, bgHeight});
    }

    public setValue(value: number) {
        // value = Math.min(value, this.config.value.max);
        // value = Math.max(value, this.config.value.min);
        // Never hand a raw float to the text: values arrive scaled from the ECU
        // and "0.9765625" would overflow the field.
        this.text.text = value.toFixed(this.decimals);
    }

    public getValue(): number {
        return parseFloat(this.text.text);
    }

}
