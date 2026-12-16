import { Logger } from 'homebridge';

/**
 * The part of Homebridge 2's `api.matter` this plugin uses. The plugin builds
 * against the Homebridge 1.x types, which have no Matter API, and `api.matter`
 * only exists on a bridge with Matter turned on.
 */
export interface MatterApi {
    uuid: { generate(data: string): string };
    deviceTypes: Record<string, unknown>;
    status?: { InvalidAction?: new (message?: string) => Error };
    registerPlatformAccessories(plugin: string, platform: string, accessories: Array<Record<string, unknown>>): Promise<void>;
    unregisterPlatformAccessories(plugin: string, platform: string, accessories: Array<{ UUID: string }>): Promise<void>;
    updateAccessoryState(uuid: string, cluster: string, attributes: Record<string, unknown>): Promise<void>;
}

export interface EnergyMeterInfo {
    /** Unique and stable: the Matter identity of the accessory comes from it. */
    id: string;
    displayName: string;
    manufacturer: string;
    model: string;
    serialNumber: string;
}

export interface EnergyReading {
    /** Power drawn now, in W. */
    power?: number;
    /** Energy used since installation, in Wh. */
    energy?: number;
    /** Whether the device is drawing power, shown as the outlet's on/off. */
    running?: boolean;
}

/**
 * A Matter outlet that only reports the power and the energy of a device that
 * HomeKit (HAP) can not report them for. The Home app shows live watts only on
 * an outlet, and counts its energy in the Energy view. The outlet can not be
 * switched: it is on while the device draws power.
 */
export class MatterEnergyMeter {
    readonly uuid: string;
    private registered = false;
    private readonly pending: EnergyReading = {};

    constructor(
        private readonly matter: MatterApi,
        private readonly log: Logger,
        private readonly plugin: string,
        private readonly platform: string,
        private readonly info: EnergyMeterInfo,
    ) {
        this.uuid = matter.uuid.generate(info.id);
    }

    async register(): Promise<void> {
        const readOnly = () => {
            const InvalidAction = this.matter.status?.InvalidAction;
            throw InvalidAction ? new InvalidAction('This outlet only reports energy') : new Error('This outlet only reports energy');
        };
        try {
            await this.matter.registerPlatformAccessories(this.plugin, this.platform, [{
                UUID: this.uuid,
                displayName: this.info.displayName,
                deviceType: this.matter.deviceTypes.OnOffOutlet,
                manufacturer: this.info.manufacturer,
                model: this.info.model,
                serialNumber: this.info.serialNumber.substring(0, 32),
                context: {},
                clusters: {
                    onOff: { onOff: this.pending.running ?? false },
                    electricalPowerMeasurement: { activePower: toMilli(this.pending.power ?? 0) },
                    electricalEnergyMeasurement: {
                        cumulativeEnergyImported: { energy: toMilli(this.pending.energy ?? 0) },
                    },
                },
                handlers: { onOff: { on: readOnly, off: readOnly, toggle: readOnly } },
            }]);
        } catch (error) {
            this.log.warn(`${this.info.displayName}: could not publish the Matter energy meter:`, error);
            return;
        }
        this.registered = true;
        // A restored accessory keeps its cached state: send the current one.
        await this.send(this.pending);
    }

    /** Send a reading, or keep it until the accessory is registered. */
    update(reading: EnergyReading) {
        Object.assign(this.pending, reading);
        if (this.registered) {
            this.send(reading).catch(() => undefined);
        }
    }

    private async send(reading: EnergyReading) {
        if (reading.running !== undefined) {
            await this.matter.updateAccessoryState(this.uuid, 'onOff', { onOff: reading.running });
        }
        if (reading.power !== undefined) {
            await this.matter.updateAccessoryState(this.uuid, 'electricalPowerMeasurement', {
                activePower: toMilli(reading.power),
            });
        }
        if (reading.energy !== undefined) {
            await this.matter.updateAccessoryState(this.uuid, 'electricalEnergyMeasurement', {
                cumulativeEnergyImported: { energy: toMilli(reading.energy) },
            });
        }
    }
}

/** Matter counts power in mW and energy in mWh. */
function toMilli(value: number): number {
    return Math.round(value * 1000);
}
