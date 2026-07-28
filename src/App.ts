import { Application } from 'pixi.js';
import { DigiFiz } from './dash/DigiFiz';
import { DataClient } from "./DataClient";
import { ServiceClient } from './service/ServiceClient';
import { ServiceScreen } from './service/ServiceScreen';

declare global {
    interface Window {
        __PIXI_APP__: App;
    }
}

export class App extends Application
 {
    private dash!: DigiFiz;
    private dataClient!: DataClient;
    private serviceScreen!: ServiceScreen;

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
            // 1:1 with DASH_SLOTS in server/src/config.ts, cpuLoad included -
            // the dash has no gauge for it, but the service screen lists every
            // channel and a short list here would silently drop the tail.
            ecuVarsConfig: [
                'speed', 'rpm', 'waterTemp', 'voltage', 'throttle', 'load',
                'boostAbs', 'boostTarget', 'baro', 'lambda', 'egt', 'iat',
                'timing', 'knock1', 'knock4', 'knock2', 'knock3', 'injTime',
                'wastegate', 'maf', 'cpuLoad',
                // Health-screen channels. They carry -1 unless that screen is
                // open and has asked the ECU to log them - see HEALTH_VARS in
                // server/src/config.ts.
                'fuelTrim', 'misfire1', 'misfire4', 'misfire2', 'misfire3',
                'o2Dynamics', 'mafModel', 'idleIntegrator', 'o2PostCat',
                'lambdaTarget',
            ],
        });

        this.dataClient = dataClient;

        // The service screen is DOM over the canvas and drives itself from the
        // same ticker, so it costs nothing while closed.
        this.serviceScreen = new ServiceScreen(dataClient, new ServiceClient(dataClient));
        this.serviceScreen.init();

        this.ticker.add((ticker) => {
            this.serviceScreen.update(ticker.deltaMS);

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
