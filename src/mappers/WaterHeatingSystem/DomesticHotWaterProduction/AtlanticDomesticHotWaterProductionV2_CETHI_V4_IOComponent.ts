import { Service } from 'homebridge';
import { Command } from 'overkiz-client';
import { Characteristics } from '../../../Platform';
import DomesticHotWaterProduction from '../DomesticHotWaterProduction';

/**
 * Atlantic / Thermor heat pump water heater (CETHI V4).
 *
 * This model has no `setAbsenceMode` / `setBoostMode` commands: away and boost
 * go through `setCurrentOperatingMode` ({ relaunch, absence }), the setpoint
 * through `setTargetTemperature`. Its power states (`io:PowerHeat*State`) are
 * counters, not the current power, so they cannot tell whether it is heating.
 * The electrical energy comes from a sensor sub-device
 * (`CumulativeElectricPowerConsumptionSensor`), reported on the thermostat as
 * the Eve "Total Consumption" characteristic.
 */
export default class AtlanticDomesticHotWaterProductionV2_CETHI_V4_IOComponent extends DomesticHotWaterProduction {
    protected MIN_TEMP = 50;
    protected MAX_TEMP = 62;
    protected TARGET_MODES = [
        Characteristics.TargetHeatingCoolingState.AUTO,
        Characteristics.TargetHeatingCoolingState.HEAT,
        Characteristics.TargetHeatingCoolingState.OFF,
    ];

    /** Boost duration in days, as the manufacturer app sends it. */
    protected readonly BOOST_DURATION = 7;

    protected registerMainService(): Service {
        const service = super.registerMainService();
        this.targetTemperature?.setProps({
            minValue: this.device.getNumber('core:MinimalTemperatureManualModeState') || this.MIN_TEMP,
            maxValue: this.device.getNumber('core:MaximalTemperatureManualModeState') || this.MAX_TEMP,
            minStep: 1,
        });
        return service;
    }

    protected getTargetStateCommands(value): Command | Array<Command> | undefined {
        const commands = Array<Command>();
        const away = this.device.get('core:OperatingModeState')?.absence === 'on';
        switch (value) {
            case Characteristics.TargetHeatingCoolingState.AUTO:
                if (away) {
                    commands.push(new Command('setCurrentOperatingMode', { relaunch: 'off', absence: 'off' }));
                }
                commands.push(new Command('setDHWMode', 'autoMode'));
                break;
            case Characteristics.TargetHeatingCoolingState.HEAT:
                if (away) {
                    commands.push(new Command('setCurrentOperatingMode', { relaunch: 'off', absence: 'off' }));
                }
                commands.push(new Command('setDHWMode', this.eco?.value ? 'manualEcoActive' : 'manualEcoInactive'));
                break;
            case Characteristics.TargetHeatingCoolingState.OFF:
                commands.push(new Command('setCurrentOperatingMode', { relaunch: 'off', absence: 'on' }));
                break;
        }
        return commands;
    }

    protected getTargetTemperatureCommands(value): Command | Array<Command> {
        return new Command('setTargetTemperature', value);
    }

    protected getOnCommands(value): Command | Array<Command> {
        if (value) {
            return [
                new Command('setBoostModeDuration', this.BOOST_DURATION),
                new Command('setCurrentOperatingMode', { relaunch: 'on', absence: 'off' }),
            ];
        }
        return new Command('setCurrentOperatingMode', { relaunch: 'off', absence: 'off' });
    }

    protected onStateChanged(name: string, value) {
        switch (name) {
            case 'io:MiddleWaterTemperatureState':
                this.currentTemperature?.updateValue(value);
                this.postpone(this.computeStates);
                break;
            case 'core:TargetTemperatureState':
                this.lastConfirmedTemperature = value;
                this.targetTemperature?.updateValue(value);
                this.postpone(this.computeStates);
                break;
            case 'io:DHWModeState':
            case 'core:OperatingModeState':
                this.postpone(this.computeStates);
                break;
            case 'core:ElectricEnergyConsumptionState':
                this.consumption?.updateValue(value / 1000);
                break;
        }
    }

    protected computeStates() {
        let targetState;
        const operatingMode = this.device.get('core:OperatingModeState') ?? {};
        this.on?.updateValue(operatingMode.relaunch === 'on');
        if (operatingMode.absence === 'on') {
            targetState = Characteristics.TargetHeatingCoolingState.OFF;
            this.currentState?.updateValue(Characteristics.CurrentHeatingCoolingState.OFF);
        } else {
            switch (this.device.get('io:DHWModeState')) {
                case 'autoMode':
                    targetState = Characteristics.TargetHeatingCoolingState.AUTO;
                    break;
                case 'manualEcoInactive':
                    this.eco?.updateValue(false);
                    targetState = Characteristics.TargetHeatingCoolingState.HEAT;
                    break;
                case 'manualEcoActive':
                    this.eco?.updateValue(true);
                    targetState = Characteristics.TargetHeatingCoolingState.HEAT;
                    break;
            }
            // No "is heating" state: the tile is orange while the water is
            // below the setpoint (or always during a boost).
            const water = this.device.getNumber('io:MiddleWaterTemperatureState');
            const target = this.device.getNumber('core:TargetTemperatureState');
            const heating = operatingMode.relaunch === 'on' || (Boolean(target) && water < target);
            this.currentState?.updateValue(heating
                ? Characteristics.CurrentHeatingCoolingState.HEAT
                : Characteristics.CurrentHeatingCoolingState.OFF);
        }
        if (this.targetState !== undefined && targetState !== undefined && this.isIdle) {
            this.targetState.updateValue(targetState);
        }
    }
}
