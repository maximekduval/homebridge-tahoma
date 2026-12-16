import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/Platform', () => ({
    Characteristics: {
        TargetHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2, AUTO: 3 },
        CurrentHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2 },
    },
    Services: {},
}));

import WaterHeater from '../src/mappers/WaterHeatingSystem/DomesticHotWaterProduction/AtlanticDomesticHotWaterProductionV2_CETHI_V4_IOComponent';
import { FakePlatform, FakeDevice, FakeCharacteristic } from './helpers';

const OFF = 0, HEAT = 1, AUTO = 3;

function makeWaterHeater(states: Record<string, unknown>) {
    const device = new FakeDevice({ widgetName: 'DomesticHotWaterProduction', states });
    const mapper = new WaterHeater(new FakePlatform() as any, {} as any, device as any) as any;
    mapper.targetState = new FakeCharacteristic('TargetHeatingCoolingState');
    mapper.currentState = new FakeCharacteristic('CurrentHeatingCoolingState');
    mapper.on = new FakeCharacteristic('On', false);
    mapper.eco = new FakeCharacteristic('Eco', false);
    mapper.consumption = new FakeCharacteristic('Total Consumption');
    return { device, mapper };
}

const sent = (commands: any) => [commands].flat().map((c: any) => [c.name, c.parameters]);

describe('CETHI V4 water heater commands', () => {
    it('sends away through the operating mode, the only command this model has', () => {
        const { mapper } = makeWaterHeater({ 'core:OperatingModeState': { relaunch: 'off', absence: 'off' } });
        expect(sent(mapper.getTargetStateCommands(OFF))).toEqual([
            ['setCurrentOperatingMode', [{ relaunch: 'off', absence: 'on' }]],
        ]);
    });

    it('leaves away before selecting a mode', () => {
        const { mapper } = makeWaterHeater({ 'core:OperatingModeState': { relaunch: 'off', absence: 'on' } });
        expect(sent(mapper.getTargetStateCommands(AUTO))).toEqual([
            ['setCurrentOperatingMode', [{ relaunch: 'off', absence: 'off' }]],
            ['setDHWMode', ['autoMode']],
        ]);
    });

    it('selects the manual mode without leaving away when not away', () => {
        const { mapper } = makeWaterHeater({ 'core:OperatingModeState': { relaunch: 'off', absence: 'off' } });
        expect(sent(mapper.getTargetStateCommands(HEAT))).toEqual([['setDHWMode', ['manualEcoInactive']]]);
        mapper.eco.value = true;
        expect(sent(mapper.getTargetStateCommands(HEAT))).toEqual([['setDHWMode', ['manualEcoActive']]]);
    });

    it('starts a boost with a duration and stops it through the operating mode', () => {
        const { mapper } = makeWaterHeater({});
        expect(sent(mapper.getOnCommands(true))).toEqual([
            ['setBoostModeDuration', [7]],
            ['setCurrentOperatingMode', [{ relaunch: 'on', absence: 'off' }]],
        ]);
        expect(sent(mapper.getOnCommands(false))).toEqual([
            ['setCurrentOperatingMode', [{ relaunch: 'off', absence: 'off' }]],
        ]);
    });

    it('sends the setpoint with setTargetTemperature', () => {
        const { mapper } = makeWaterHeater({});
        expect(sent(mapper.getTargetTemperatureCommands(55))).toEqual([['setTargetTemperature', [55]]]);
    });
});

describe('CETHI V4 water heater states', () => {
    it('shows the mode, the boost and away', () => {
        const { mapper, device } = makeWaterHeater({
            'core:OperatingModeState': { relaunch: 'off', absence: 'off' },
            'io:DHWModeState': 'autoMode',
            'io:MiddleWaterTemperatureState': 50,
        });
        mapper.computeStates();
        expect(mapper.targetState.value).toBe(AUTO);
        expect(mapper.on.value).toBe(false);

        device.set('core:OperatingModeState', { relaunch: 'on', absence: 'off' });
        mapper.computeStates();
        expect(mapper.on.value).toBe(true);
        expect(mapper.currentState.value).toBe(HEAT);

        device.set('core:OperatingModeState', { relaunch: 'off', absence: 'on' });
        mapper.computeStates();
        expect(mapper.targetState.value).toBe(OFF);
        expect(mapper.currentState.value).toBe(OFF);
    });

    it('is heating only while the water is below the setpoint', () => {
        const { mapper, device } = makeWaterHeater({
            'core:OperatingModeState': { relaunch: 'off', absence: 'off' },
            'io:DHWModeState': 'manualEcoInactive',
            'io:MiddleWaterTemperatureState': 50,
            'core:TargetTemperatureState': 55,
        });
        mapper.computeStates();
        expect(mapper.currentState.value).toBe(HEAT);
        device.set('io:MiddleWaterTemperatureState', 55.5);
        mapper.computeStates();
        expect(mapper.currentState.value).toBe(OFF);
    });

    it('ignores the unrelated temperature state', () => {
        const { mapper } = makeWaterHeater({});
        mapper.currentTemperature = new FakeCharacteristic('CurrentTemperature', 50);
        mapper.onStateChanged('core:TemperatureState', 40);
        expect(mapper.currentTemperature.value).toBe(50);
    });

    it('reports the hot water produced in litres', () => {
        const { mapper } = makeWaterHeater({});
        mapper.hotWater = new FakeCharacteristic('Hot Water Produced');
        mapper.onStateChanged('core:V40WaterVolumeEstimationState', 64419);
        expect(mapper.hotWater.value).toBe(64419);
    });

    it('reports the electrical energy of the sensor in kWh', () => {
        const { mapper } = makeWaterHeater({});
        mapper.onStateChanged('core:ElectricEnergyConsumptionState', 2555981);
        expect(mapper.consumption.value).toBeCloseTo(2555.981);
    });
});

describe('CETHI V4 water heater power', () => {
    const MIN = 60 * 1000;

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function makeRunningHeater() {
        const { mapper, device } = makeWaterHeater({
            'core:OperatingModeState': { relaunch: 'off', absence: 'off' },
            'io:DHWModeState': 'autoMode',
            'io:MiddleWaterTemperatureState': 56,
            'core:TargetTemperatureState': 55,
        });
        mapper.power = new FakeCharacteristic('Current Consumption');
        // Startup: both counters arrive together.
        mapper.onStateChanged('io:PowerHeatPumpState', 54093);
        mapper.onStateChanged('io:PowerHeatElectricalState', 14663);
        return { mapper, device };
    }

    it('shows heating as soon as a counter moves, then measures the power', () => {
        const { mapper } = makeRunningHeater();
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54159);
        vi.advanceTimersByTime(1000);
        expect(mapper.currentState.value).toBe(HEAT);
        // The first increase gives no power: the time it took is unknown.
        expect(mapper.power.value).toBe(0);

        vi.advanceTimersByTime(10 * MIN - 1000);
        mapper.onStateChanged('io:PowerHeatPumpState', 54224);
        // 65 Wh in 10 minutes
        expect(mapper.power.value).toBe(390);
    });

    it('does not count the other counter of the first update as energy', () => {
        const { mapper } = makeRunningHeater();
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54159);
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54225);
        expect(mapper.power.value).toBe(396);
    });

    it('stops heating and shows 0 W when the counters stop', () => {
        const { mapper } = makeRunningHeater();
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54159);
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54225);
        vi.advanceTimersByTime(21 * MIN);
        expect(mapper.power.value).toBe(0);
        expect(mapper.currentState.value).toBe(OFF);
    });

    it('shows the last running power when the heater starts again', () => {
        const { mapper } = makeRunningHeater();
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54159);
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54225);
        vi.advanceTimersByTime(120 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54240);
        expect(mapper.power.value).toBe(396);
        vi.advanceTimersByTime(1000);
        expect(mapper.currentState.value).toBe(HEAT);
    });

    it('uses the temperature until the counters tell', () => {
        const { mapper, device } = makeRunningHeater();
        device.set('io:MiddleWaterTemperatureState', 40);
        mapper.computeStates();
        expect(mapper.currentState.value).toBe(HEAT);
        vi.advanceTimersByTime(21 * MIN);
        expect(mapper.currentState.value).toBe(OFF);
    });

    it('ignores the same values sent again', () => {
        const { mapper } = makeRunningHeater();
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54093);
        mapper.onStateChanged('io:PowerHeatElectricalState', 14663);
        vi.advanceTimersByTime(11 * MIN);
        expect(mapper.currentState.value).toBe(OFF);
    });

    it('feeds the Matter energy meter', () => {
        const { mapper } = makeRunningHeater();
        mapper.energyMeter = { update: vi.fn() };
        mapper.onStateChanged('core:ElectricEnergyConsumptionState', 2557372);
        expect(mapper.energyMeter.update).toHaveBeenCalledWith({ energy: 2557372 });
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54159);
        expect(mapper.energyMeter.update).toHaveBeenLastCalledWith({ power: 0, running: true });
        vi.advanceTimersByTime(10 * MIN);
        mapper.onStateChanged('io:PowerHeatPumpState', 54225);
        expect(mapper.energyMeter.update).toHaveBeenLastCalledWith({ power: 396, running: true });
    });
});
