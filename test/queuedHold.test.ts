import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExecutionState } from 'overkiz-client';

vi.mock('../src/Platform', () => ({
    Characteristics: {
        TargetHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2, AUTO: 3 },
        CurrentHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2 },
    },
    Services: {},
}));

import AtlanticZone from '../src/mappers/HeatingSystem/AtlanticPassAPCHeatingAndCoolingZone';
import { FakePlatform, FakeDevice, FakeCharacteristic } from './helpers';

const QUEUED = 'QUEUED_GATEWAY_SIDE';
const OFF = 0;
const HEAT = 1;

/**
 * A zone that is off. Turning it on sends "Heating on, manual mode", which the
 * box usually only queues (QUEUED_GATEWAY_SIDE) and applies about a minute later.
 */
function makeZone() {
    const platform = new FakePlatform();
    const device = new FakeDevice({
        label: 'Office A',
        widgetName: 'AtlanticPassAPCHeatingAndCoolingZone',
        states: {
            'core:HeatingOnOffState': 'off',
            'io:PassAPCHeatingModeState': 'manu',
            'core:HeatingTargetTemperatureState': 18,
        },
        commands: ['setHeatingTargetTemperature', 'setHeatingOnOffState'],
    });
    const zone = new AtlanticZone(platform as any, {} as any, device as any) as any;
    zone.targetState = new FakeCharacteristic('TargetHeatingCoolingState', OFF);
    zone.currentState = new FakeCharacteristic('CurrentHeatingCoolingState', OFF);
    zone.targetTemperature = new FakeCharacteristic('TargetTemperature', 18);
    zone.currentTemperature = new FakeCharacteristic('CurrentTemperature', 17);
    zone.lastConfirmedTemperature = 18;
    zone.prog = new FakeCharacteristic('Prog', false);
    const actions: Array<any> = [];
    platform.executeAction.mockImplementation(async (_label, action) => {
        actions.push(action);
        return 'exec-' + actions.length;
    });
    // In the order they were written, whatever their level.
    const logged: Array<string> = [];
    for (const level of ['info', 'warn', 'error'] as const) {
        platform.log[level].mockImplementation((...args: Array<unknown>) => logged.push(args.join(' ')));
    }
    const lines = () => logged.map((line) => line.replace(/ in \d+\.\ds/, ' in Xs').replace(/after \d+(\.\d)?s/, 'after Xs'));
    /** The device reports a state, as an event from the cloud. */
    const report = (name: string, value: unknown) => {
        device.set(name, value);
        zone.onStatesChanged([{ name, value }]);
    };
    return { platform, device, zone, actions, lines, report };
}

/** Turn the zone on (HomeKit already shows Heat) and let the box queue it. */
async function turnOnQueued(zone: any, actions: Array<any>) {
    zone.targetState.updateValue(HEAT);
    zone.setTargetState(HEAT);
    await vi.advanceTimersByTimeAsync(100);
    actions[actions.length - 1].emit('update', QUEUED, { timeToNextState: -1 });
}

describe('commands queued by the box', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('keeps the tile on the requested mode until the device applies it', async () => {
        const { zone, actions, lines, report } = makeZone();
        await turnOnQueued(zone, actions);
        expect(zone.isIdle).toBe(false);

        // An old state reported meanwhile does not put Off back on the tile.
        report('core:HeatingOnOffState', 'off');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(zone.targetState.value).toBe(HEAT);

        await vi.advanceTimersByTimeAsync(50_000);
        report('core:HeatingOnOffState', 'on');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(zone.isIdle).toBe(true);
        expect(zone.targetState.value).toBe(HEAT);
        expect(lines()).toEqual([
            '[Office A] Heating on, manual mode: sending',
            '[Office A] Heating on, manual mode: queued by the box in Xs, waiting for the device',
            '[Office A] Heating on, manual mode: applied by the device after Xs',
        ]);
    });

    it('sends the commands again once when the device still lacks them after 2 minutes', async () => {
        const { zone, actions, lines, platform } = makeZone();
        await turnOnQueued(zone, actions);

        await vi.advanceTimersByTimeAsync(120_000);
        await vi.advanceTimersByTimeAsync(100);
        expect(actions).toHaveLength(2);
        expect(actions[1].commands.map((c: any) => [c.name, c.parameters])).toEqual([
            ['setHeatingOnOffState', ['on']],
            ['setPassAPCHeatingMode', ['manu']],
        ]);
        expect(zone.targetState.value).toBe(HEAT);

        // Queued again and still not applied: no third sending, the real state is read back.
        actions[1].emit('update', QUEUED, { timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(120_100);
        expect(actions).toHaveLength(2);
        expect(platform.resyncDeviceStates).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(zone.targetState.value).toBe(OFF);
        expect(lines()).toEqual([
            '[Office A] Heating on, manual mode: sending',
            '[Office A] Heating on, manual mode: queued by the box in Xs, waiting for the device',
            '[Office A] Heating on, manual mode: not applied by the device after Xs, sending again',
            '[Office A] Heating on, manual mode: sending (sent again)',
            '[Office A] Heating on, manual mode: queued by the box in Xs, waiting for the device',
            '[Office A] Heating on, manual mode: still not applied by the device, HomeKit shows the real state again',
        ]);
    });

    it('keeps holding a queued "on" while a setpoint sent after it completes', async () => {
        const { zone, actions, report } = makeZone();
        await turnOnQueued(zone, actions);

        zone.setTargetTemperature(19);
        await vi.advanceTimersByTimeAsync(100);
        report('core:HeatingTargetTemperatureState', 19);
        actions[1].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(1_000);
        // The zone is still reported off: the tile must not go back to Off.
        expect(zone.targetState.value).toBe(HEAT);

        report('core:HeatingOnOffState', 'on');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(zone.targetState.value).toBe(HEAT);
        expect(zone.targetTemperature.value).toBe(19);
    });

    it('drops a queued "on" replaced by a newer "off"', async () => {
        const { zone, actions } = makeZone();
        await turnOnQueued(zone, actions);

        zone.targetState.updateValue(OFF);
        zone.setTargetState(OFF);
        await vi.advanceTimersByTimeAsync(100);
        actions[1].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(121_000);
        // "on" is not sent again: only the manual mode was left, and the zone has it.
        expect(actions).toHaveLength(2);
        expect(zone.isIdle).toBe(true);
    });

    it('does not hold commands the device already has', async () => {
        const { zone, actions, lines, device } = makeZone();
        device.set('core:HeatingOnOffState', 'on');
        await turnOnQueued(zone, actions);
        expect(zone.isIdle).toBe(true);
        expect(lines()[1]).toBe('[Office A] Heating on, manual mode: queued by the box in Xs, the device already has it');
    });
});
