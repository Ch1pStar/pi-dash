import { Container } from "pixi.js";

type DashConfig = {
    screen: {
        width: number;
        height: number;
    }
}

export class Dash extends Container {
    protected config: DashConfig;

    constructor(config: DashConfig) {
        super();
        this.config = config;
    }
}
