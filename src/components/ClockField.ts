import { TextField } from "./TextField";

export class ClockField extends TextField {
    private hours: number = 0;
    private minutes: number = 0;
    private seconds: number = 0;

    public async init() {
        await super.init({bgWidth: 220, bgHeight: 44});
    }

    public setValue(timestamp: number): void {
        const date = new Date(timestamp);
        const hours = date.getHours();
        const minutes = date.getMinutes();
        const seconds = date.getSeconds();

        if(hours !== this.hours || minutes !== this.minutes || seconds !== this.seconds) {
            this.hours = hours;
            this.minutes = minutes;
            this.seconds = seconds;
            this.text.text = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        }
    }
}