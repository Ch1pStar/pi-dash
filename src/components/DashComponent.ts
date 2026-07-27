import { Container } from "pixi.js";

type DashComponentConfig = {
    bgColors: {
        active: number;
        inactive: number;
    },
    textColors: {
        active: number;
        inactive: number;
    }
}

export interface DashComponentOptions {
    isActive?: boolean;
    label?: string;
    config?: DashComponentConfig;
}

export abstract class DashComponent extends Container {
    public label: string = '';
    public abstract init(options?: any): Promise<void>;
    
    public setValue(value: any): void {}
    public getValue(): any { return null; }

    private isActive: boolean = false;
    
    protected config: DashComponentConfig = {
        bgColors: {
            active: 0x03A050,
            inactive: 0x666666,
        },
        textColors: {
            active: 0xfdfed5,
            inactive: 0x999999,
        }
    }

    public constructor(options?: DashComponentOptions) {
        super();
        this.isActive = options?.isActive || this.isActive;
        this.label = options?.label || this.label;
        this.config = options?.config || this.config;
    }

    public setActive(isActive: boolean): void {
        this.isActive = isActive;
    }

    public getActive(): boolean {
        return this.isActive;
    }
}
