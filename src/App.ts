import { Application } from 'pixi.js';
import { DigiFiz } from './dash/DigiFiz';
import { DataClient } from "./DataClient";

declare global {
    interface Window {
        __PIXI_APP__: App;
    }
}

export class App extends Application
 {
    private dash!: DigiFiz;
    private dataClient!: DataClient;

    async init() {
        await super.init({
            background: '#000000',
            resizeTo: window,
            antialias: true,
            resolution: 1,
            autoStart: true,
            sharedTicker: true,
        });
        window.__PIXI_APP__ = this;
        document.body.appendChild(this.canvas);

        this.dash = new DigiFiz({
            screen: {
                width: 1024,
                height: 600,
            }
        });
        this.stage.addChild(this.dash);

        await this.dash.init();
        this.dash.setActive(false);
        this.initDataClient();
    }

    private initDataClient() {        
        const dash = this.dash;
        const dataClient = new DataClient({
            connectionStatusCallback: (value) => this.dash.setConnStatus(value),
            ecuVarsConfig: [
                'speed', 'rpm', 'waterTemp', 'voltage', 'throttle', 'load',
                'boostAbs', 'boostTarget', 'baro', 'lambda', 'egt', 'iat',
                'timing', 'knock1', 'knock4', 'knock2', 'knock3', 'injTime',
                'wastegate', 'maf',
            ],
        });

        this.dataClient = dataClient;
        this.ticker.add((ticker) => {
            if(!dataClient.isConnected || !dataClient.hasData) {
                dash.setActive(false);
                return;
            }

            dash.setActive(true);
            dash.setSpeed(dataClient.speed);
            dash.setRpm(dataClient.rpm);
            dash.setWaterTemp(dataClient.waterTemp);
            dash.setVoltage(dataClient.voltage);
            dash.setThrottle(dataClient.throttle);
            dash.setAfr(dataClient.afr);
            dash.setEgt(dataClient.egt);
            dash.setBoost(dataClient.boost);
            dash.setIat(dataClient.iat);
            dash.setKnock(dataClient.knock);

            // Filters advance on elapsed time, so the gauges behave the same
            // whether the browser is holding 60fps or dropping frames.
            dash.update(ticker.deltaMS);
        });
    }
}
