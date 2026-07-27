import { TextField } from "./TextField";

export class StatusField extends TextField {

    public async init() {
        await super.init({bgWidth: 90, bgHeight: 44});
    }

    public setValue(value: boolean): void {
        const textColor = value ? '#fdfed5' : '#ff0000';

        this.text.style.fill = textColor;
        this.text.text = value ? 'on' : 'off';
    }

    public getValue(): boolean {
        return this.text.text === 'on';
    }
}
