import { Characteristic, Service } from 'homebridge';
import { Characteristics, Services } from '../../Platform';
import { Command } from 'overkiz-client';
import HeatingSystem from '../HeatingSystem';

// Values reported by io:PassAPCOperatingModeState / accepted by setPassAPCOperatingMode.
enum PassAPCOperatingMode {
    Auto = 'auto',
    Cooling = 'cooling',
    Drying = 'drying',
    Heating = 'heating',
    Stop = 'stop',
}

interface IModeSwitch {
    mode: PassAPCOperatingMode;
    on?: Characteristic;
    subtype: string;
}

/**
 * Mode selector of an Atlantic PassAPC heat pump. It has no temperature
 * sensor and no setpoint of its own (those belong to the zones), so a HomeKit
 * Thermostat showed a meaningless dial (0° / 10°) and had no room for the
 * drying mode. Each mode is exposed instead as a switch; the switches act as
 * radio buttons: turning one on selects its mode, turning the active one off
 * stops the system, and all of them off means "stopped".
 */
export default class AtlanticPassAPCZoneControl extends HeatingSystem {
    // The subtype of the drying switch is kept from the previous versions, so
    // that HomeKit keeps that switch (room, scenes) when updating.
    protected readonly MODE_SWITCHES: Array<IModeSwitch> = [
        { mode: PassAPCOperatingMode.Heating, subtype: 'heating' },
        { mode: PassAPCOperatingMode.Cooling, subtype: 'cooling' },
        { mode: PassAPCOperatingMode.Auto, subtype: 'auto' },
        { mode: PassAPCOperatingMode.Drying, subtype: 'dehumidifier' },
    ];

    protected registerServices(): Array<Service> {
        return this.MODE_SWITCHES.map((modeSwitch) => {
            const service = this.registerService(Services.Switch, modeSwitch.subtype);
            modeSwitch.on = service.getCharacteristic(Characteristics.On);
            modeSwitch.on.onSet((value) => this.onModeSwitchWrite(modeSwitch, Boolean(value)));
            return service;
        });
    }

    protected onModeSwitchWrite(modeSwitch: IModeSwitch, value: boolean): Promise<void> {
        const mode = value ? modeSwitch.mode : PassAPCOperatingMode.Stop;
        // Radio buttons: the other switches go off at once, the device states
        // confirm it once the command is done.
        this.showMode(mode);
        return this.answerHomeKit(this.setTargetState(mode), this.describeTargetState(mode));
    }

    protected getTargetStateCommands(mode: PassAPCOperatingMode): Array<Command> {
        switch (mode) {
            case PassAPCOperatingMode.Auto:
                return [
                    new Command('setPassAPCOperatingMode', PassAPCOperatingMode.Heating),
                    new Command('setHeatingCoolingAutoSwitch', 'on'),
                ];

            case PassAPCOperatingMode.Heating:
            case PassAPCOperatingMode.Cooling:
            case PassAPCOperatingMode.Drying:
                return [
                    new Command('setPassAPCOperatingMode', mode),
                    new Command('setHeatingCoolingAutoSwitch', 'off'),
                ];

            default:
                return [new Command('setPassAPCOperatingMode', PassAPCOperatingMode.Stop)];
        }
    }

    protected getTargetTemperatureCommands(): Array<Command> {
        return [];
    }

    /** The mode the device is in, as one of the switches (or Stop). */
    protected readMode(): PassAPCOperatingMode | undefined {
        const isAuto = this.device.get('core:HeatingCoolingAutoSwitchState') === 'on';
        const mode = this.device.get('io:PassAPCOperatingModeState');
        switch (mode) {
            case PassAPCOperatingMode.Heating:
            case PassAPCOperatingMode.Cooling:
                return isAuto ? PassAPCOperatingMode.Auto : mode;
            case PassAPCOperatingMode.Auto:
            case PassAPCOperatingMode.Drying:
            case PassAPCOperatingMode.Stop:
                return mode;
            default:
                return undefined;
        }
    }

    protected showMode(mode: PassAPCOperatingMode) {
        for (const modeSwitch of this.MODE_SWITCHES) {
            modeSwitch.on?.updateValue(modeSwitch.mode === mode);
        }
    }

    /** After a command that did not go through: show the mode of the device. */
    protected restoreTargetState() {
        const mode = this.readMode();
        if (mode !== undefined) {
            this.showMode(mode);
        }
    }

    protected onStateChanged(name, value) {
        switch (name) {
            case 'io:PassAPCOperatingModeState':
            case 'core:HeatingCoolingAutoSwitchState':
                this.postpone(this.computeStates);
                break;
            default:
                super.onStateChanged(name, value);
                break;
        }
    }

    protected computeStates() {
        if (this.isIdle) {
            this.restoreTargetState();
        }
    }
}
