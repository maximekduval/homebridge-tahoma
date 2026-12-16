import { Characteristic, Service } from 'homebridge';
import { Command } from 'overkiz-client';
import { Characteristics } from '../../../Platform';
import { CurrentConsumptionCharacteristic, HotWaterProducedCharacteristic } from '../../../CustomCharacteristics';
import { MatterEnergyMeter } from '../../../matter/MatterEnergyMeter';
import DomesticHotWaterProduction from '../DomesticHotWaterProduction';

/**
 * Atlantic / Thermor heat pump water heater (CETHI V4).
 *
 * This model has no `setAbsenceMode` / `setBoostMode` commands: away and boost
 * go through `setCurrentOperatingMode` ({ relaunch, absence }), the setpoint
 * through `setTargetTemperature`.
 *
 * `io:PowerHeatPumpState` and `io:PowerHeatElectricalState` are not powers but
 * energy counters in Wh, one for the heat pump and one for the electric
 * heating element. The box updates them about every 10 minutes while the
 * water heater runs. Their increase gives the power (Eve "Current
 * Consumption") and whether the water heater is heating.
 * The total electrical energy comes from a sensor sub-device
 * (`CumulativeElectricPowerConsumptionSensor`), reported on the thermostat as
 * the Eve "Total Consumption" characteristic.
 * `core:V40WaterVolumeEstimationState` only ever increases, by about the
 * volume heated while the heat pump runs: it is reported as the hot water
 * produced since installation, in litres at 40 °C.
 *
 * HomeKit (HAP) has no power or energy characteristic that the Home app shows.
 * On a bridge with Matter turned on (Homebridge 2), the power and the energy
 * are also published as a Matter outlet, which the Home app shows with live
 * watts and counts in its Energy view.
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
    /**
     * Without any new energy for this long, the water heater has stopped
     * (the counters move about every 10 minutes while it runs).
     */
    protected readonly IDLE_DELAY = 20 * 60 * 1000;
    /** Counter updates closer than this are merged into the next one. */
    protected readonly MIN_POWER_INTERVAL = 60 * 1000;

    protected power: Characteristic | undefined;
    protected hotWater: Characteristic | undefined;
    protected energyMeter: MatterEnergyMeter | undefined;
    /** Last value of each energy counter, in Wh. */
    private readonly energyCounters = new Map<string, number>();
    /** Energy (Wh) and time of the last power computation. */
    private lastEnergy: { wh: number; at: number } | undefined;
    /** Power while running, kept to show when the heater starts again. */
    private runningPower: number | undefined;
    /** Whether the counters move; undefined until known. */
    private running: boolean | undefined;
    private idleTimer: ReturnType<typeof setTimeout> | undefined;

    protected registerMainService(): Service {
        const service = super.registerMainService();
        service.addOptionalCharacteristic(CurrentConsumptionCharacteristic);
        this.power = service.getCharacteristic(CurrentConsumptionCharacteristic);
        this.energyMeter ??= this.platform.createEnergyMeter({
            id: this.device.uuid + ':energy',
            displayName: this.device.label + ' Energy',
            manufacturer: this.device.manufacturer,
            model: this.device.model,
            serialNumber: this.device.address,
        });
        if (this.device.hasState('core:V40WaterVolumeEstimationState')) {
            service.addOptionalCharacteristic(HotWaterProducedCharacteristic);
            this.hotWater = service.getCharacteristic(HotWaterProducedCharacteristic);
        }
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
                this.energyMeter?.update({ energy: Number(value) });
                break;
            case 'io:PowerHeatPumpState':
            case 'io:PowerHeatElectricalState':
                this.onEnergyCounter(name, Number(value));
                break;
            case 'core:V40WaterVolumeEstimationState':
                this.hotWater?.updateValue(Math.round(Number(value)));
                break;
        }
    }

    /**
     * Turn the energy counters into a power and a running state. The first
     * increase after a pause only tells that the heater runs: the energy may
     * have been used just now or long ago, so the power shown is the last one
     * measured while running.
     */
    protected onEnergyCounter(name: string, value: number) {
        if (!Number.isFinite(value)) {
            return;
        }
        const known = this.energyCounters.has(name);
        this.energyCounters.set(name, value);
        const wh = [...this.energyCounters.values()].reduce((sum, v) => sum + v, 0);
        const now = Date.now();
        const last = this.lastEnergy;
        if (!known || last === undefined || wh < last.wh) {
            // First value of a counter, or a counter was reset: start again
            // from here.
            this.lastEnergy = { wh, at: now };
            this.armIdleTimer();
            return;
        }
        if (wh === last.wh) {
            return;
        }
        const elapsed = now - last.at;
        if (elapsed < this.MIN_POWER_INTERVAL) {
            // Both counters of one update: measure them with the next one.
            return;
        }
        if (this.running && elapsed <= this.IDLE_DELAY) {
            this.runningPower = Math.round((wh - last.wh) * 3600000 / elapsed);
        }
        this.lastEnergy = { wh, at: now };
        this.setRunning(true);
        this.armIdleTimer();
    }

    private armIdleTimer() {
        if (this.idleTimer !== undefined) {
            clearTimeout(this.idleTimer);
        }
        this.idleTimer = setTimeout(() => {
            this.idleTimer = undefined;
            this.setRunning(false);
        }, this.IDLE_DELAY);
        this.idleTimer.unref?.();
    }

    private setRunning(running: boolean) {
        this.running = running;
        const power = running ? this.runningPower ?? 0 : 0;
        this.power?.updateValue(power);
        this.energyMeter?.update({ power, running });
        this.postpone(this.computeStates);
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
            // No "is heating" state: the tile is orange while the energy
            // counters move, or during a boost. Until the counters tell, the
            // water below the setpoint is taken as heating.
            let heating: boolean;
            if (this.running !== undefined) {
                heating = this.running;
            } else {
                const water = this.device.getNumber('io:MiddleWaterTemperatureState');
                const target = this.device.getNumber('core:TargetTemperatureState');
                heating = Boolean(target) && water < target;
            }
            heating = heating || operatingMode.relaunch === 'on';
            this.currentState?.updateValue(heating
                ? Characteristics.CurrentHeatingCoolingState.HEAT
                : Characteristics.CurrentHeatingCoolingState.OFF);
        }
        if (this.targetState !== undefined && targetState !== undefined && this.isIdle) {
            this.targetState.updateValue(targetState);
        }
    }
}
