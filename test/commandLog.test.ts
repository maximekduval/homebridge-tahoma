import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command, ExecutionState } from 'overkiz-client';

vi.mock('../src/Platform', () => ({
    Characteristics: {
        TargetHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2, AUTO: 3 },
        CurrentHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2 },
    },
    Services: {},
}));

import AtlanticZone from '../src/mappers/HeatingSystem/AtlanticPassAPCHeatingAndCoolingZone';
import {
    describeFailure, describeHeatingCommands, formatDuration, formatTemperature, requestedCurrentSetpoint,
} from '../src/commandLabels';
import { FakePlatform, FakeDevice, FakeCharacteristic } from './helpers';

describe('commandLabels', () => {
    it('formats temperatures and durations', () => {
        expect(formatTemperature(17)).toBe('17°C');
        expect(formatTemperature('17.5')).toBe('17.5°C');
        expect(formatDuration(4_820)).toBe('4.8s');
    });

    it('translates failure types and keeps the raw code', () => {
        expect(describeFailure('DEVICE_DEFECT')).toBe('device unavailable (DEVICE_DEFECT)');
        expect(describeFailure('SOMETHING_NEW')).toBe('SOMETHING_NEW');
        expect(describeFailure(undefined)).toBe('no reason given');
    });

    it('names the heating commands', () => {
        expect(describeHeatingCommands([new Command('setHeatingTargetTemperature', 17.5)])).toBe('Target temperature 17.5°C');
        expect(describeHeatingCommands([
            new Command('setHeatingOnOffState', 'on'), new Command('setPassAPCHeatingMode', 'manu'),
        ])).toBe('Heating on, manual mode');
        expect(describeHeatingCommands([new Command('setHeatingOnOffState', 'off')])).toBe('Heating off');
        expect(describeHeatingCommands([new Command('setPassAPCHeatingMode', 'internalScheduling')])).toBe('Schedule mode');
        expect(describeHeatingCommands([
            new Command('setDerogatedTargetTemperature', 20), new Command('setDerogationTime', 2),
            new Command('setDerogationOnOffState', 'on'),
        ])).toBe('Target temperature 20°C (temporary)');
        expect(describeHeatingCommands([new Command('somethingElse', 3)])).toBe('somethingElse[3]');
    });

    it('only checks the setpoint in force, not a schedule profile setpoint', () => {
        expect(requestedCurrentSetpoint([new Command('setHeatingTargetTemperature', 17)])).toBe(17);
        expect(requestedCurrentSetpoint([new Command('setComfortHeatingTargetTemperature', 17)])).toBeUndefined();
    });
});

describe('heating command log', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function makeZone() {
        const platform = new FakePlatform();
        const device = new FakeDevice({
            label: 'Office A',
            widgetName: 'AtlanticPassAPCHeatingAndCoolingZone',
            states: { 'core:HeatingOnOffState': 'on', 'core:HeatingTargetTemperatureState': 18 },
            commands: ['setHeatingTargetTemperature', 'setHeatingOnOffState'],
        });
        const zone = new AtlanticZone(platform as any, {} as any, device as any) as any;
        zone.targetState = new FakeCharacteristic('TargetHeatingCoolingState', 1);
        zone.currentState = new FakeCharacteristic('CurrentHeatingCoolingState', 1);
        zone.targetTemperature = new FakeCharacteristic('TargetTemperature', 18);
        zone.currentTemperature = new FakeCharacteristic('CurrentTemperature', 19);
        zone.lastConfirmedTemperature = 18;
        zone.prog = new FakeCharacteristic('Prog', false);
        const actions: Array<any> = [];
        platform.executeAction.mockImplementation(async (_label, action) => {
            actions.push(action);
            return 'exec-' + actions.length;
        });
        const lines = () => [
            ...platform.log.info.mock.calls, ...platform.log.warn.mock.calls, ...platform.log.error.mock.calls,
        ].map((args) => args.join(' '));
        return { platform, device, zone, actions, lines };
    }

    function report(zone: any, device: FakeDevice, value: number) {
        device.set('core:HeatingTargetTemperatureState', value);
        zone.onStatesChanged([{ name: 'core:HeatingTargetTemperatureState', value }]);
    }

    it('replays a setpoint sequence with a failure and a retry, with readable lines', async () => {
        const { zone, device, actions, platform } = makeZone();
        const logged: Array<string> = [];
        for (const level of ['info', 'warn', 'error'] as const) {
            platform.log[level].mockImplementation((...args: Array<unknown>) => logged.push(args.join(' ')));
        }

        zone.onTargetTemperatureWrite(17.5);
        await vi.advanceTimersByTimeAsync(1_600);
        await vi.advanceTimersByTimeAsync(4_900);
        actions[0].emit('update', ExecutionState.FAILED, { failureType: 'DEVICE_DEFECT', timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(1_100); // retry 1/5 goes out
        await vi.advanceTimersByTimeAsync(18_000);
        zone.onTargetTemperatureWrite(17); // the retry is still running
        await vi.advanceTimersByTimeAsync(1_600);
        expect(actions).toHaveLength(2); // 17 waits for the retry
        await vi.advanceTimersByTimeAsync(2_000);
        report(zone, device, 17.5);
        actions[1].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(0);
        expect(actions).toHaveLength(3);
        await vi.advanceTimersByTimeAsync(4_000);
        actions[2].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        report(zone, device, 17);

        expect(logged.map((line) => line.replace(/ in \d+\.\ds/, ' in Xs'))).toEqual([
            '[Office A] Target temperature 17.5°C: sending',
            '[Office A] Target temperature 17.5°C: failed in Xs, device unavailable (DEVICE_DEFECT)',
            '[Office A] Target temperature 17.5°C: retry 1/5 in 1s',
            '[Office A] Target temperature 17.5°C: sending (retry 1/5)',
            '[Office A] Target temperature 17°C: waiting for the previous command to finish',
            '[Office A] Target temperature 17.5°C: done in Xs, the device confirms 17.5°C',
            '[Office A] Target temperature 17°C: sending',
            '[Office A] Target temperature 17°C: done in Xs',
            '[Office A] Target temperature 17°C: the device confirms 17°C',
        ]);
    });

    it('logs a setpoint replaced while it waits, and skips one the device already has', async () => {
        const { zone, device, actions, platform } = makeZone();
        const logged: Array<string> = [];
        for (const level of ['info', 'warn', 'error'] as const) {
            platform.log[level].mockImplementation((...args: Array<unknown>) => logged.push(args.join(' ')));
        }

        zone.onTargetTemperatureWrite(19);
        await vi.advanceTimersByTimeAsync(1_600); // 19 goes out
        zone.onTargetTemperatureWrite(21);
        await vi.advanceTimersByTimeAsync(1_600); // 21 waits for 19
        zone.onTargetTemperatureWrite(19);
        await vi.advanceTimersByTimeAsync(1_600); // 19 replaces the waiting 21
        report(zone, device, 19);
        actions[0].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(0);
        expect(actions).toHaveLength(1); // the device already has 19

        zone.onTargetTemperatureWrite(18);
        await vi.advanceTimersByTimeAsync(1_600);
        expect(actions).toHaveLength(2); // nothing left running: 18 goes out at once

        expect(logged.map((line) => line.replace(/ in \d+\.\ds/, ' in Xs'))).toEqual([
            '[Office A] Target temperature 19°C: sending',
            '[Office A] Target temperature 21°C: waiting for the previous command to finish',
            '[Office A] Target temperature 21°C: skipped, replaced by Target temperature 19°C',
            '[Office A] Target temperature 19°C: done in Xs, the device confirms 19°C',
            '[Office A] Target temperature 19°C: not sent, the device already has it',
            '[Office A] Target temperature 18°C: sending',
        ]);
    });

    it('logs a replaced command on the same stream as its failure', async () => {
        const { zone, actions, platform } = makeZone();
        zone.onTargetTemperatureWrite(17.5);
        await vi.advanceTimersByTimeAsync(1_600);
        zone.onTargetTemperatureWrite(18); // written while 17.5 runs
        actions[0].emit('update', ExecutionState.FAILED, { failureType: 'DATA_TRANSPORT_SERVICE_ERROR', timeToNextState: -1 });

        // Homebridge writes warn and error to stderr, info to stdout: both on
        // stderr, the UI cannot show them in the wrong order.
        expect(platform.log.error).toHaveBeenCalledWith(
            '[Office A]', expect.stringMatching(/^Target temperature 17\.5°C: failed/),
        );
        expect(platform.log.warn).toHaveBeenCalledWith(
            '[Office A]', 'Target temperature 17.5°C: not retried, replaced by a newer setpoint',
        );
    });

    it('warns when the device reports another setpoint than the one sent', async () => {
        const { zone, device, actions, lines } = makeZone();
        zone.setTargetTemperature(21);
        await vi.advanceTimersByTimeAsync(100);
        actions[0].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        report(zone, device, 20);
        await vi.advanceTimersByTimeAsync(zone.CONFIRMATION_DELAY);

        expect(lines()).toContain('[Office A] Target temperature 21°C: the device reports 20°C instead of 21°C');
    });

    it('says nothing more when the device does not report its setpoint', async () => {
        const { zone, actions, platform } = makeZone();
        zone.setTargetTemperature(21);
        await vi.advanceTimersByTimeAsync(100);
        actions[0].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(zone.CONFIRMATION_DELAY);

        expect(platform.log.warn).not.toHaveBeenCalled();
    });

    it('names on and off', async () => {
        const { zone, actions, lines } = makeZone();
        zone.setTargetState(0);
        await vi.advanceTimersByTimeAsync(100);
        actions[0].emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });

        expect(lines()).toEqual([
            '[Office A] Heating off: sending',
            expect.stringMatching(/^\[Office A\] Heating off: done in \d+\.\ds$/),
        ]);
    });

    it('keeps the raw command names in the debug log', async () => {
        const { zone, platform } = makeZone();
        zone.setTargetTemperature(21);
        await vi.advanceTimersByTimeAsync(100);

        expect(platform.log.debug).toHaveBeenCalledWith('[Office A]', 'command', 'setHeatingTargetTemperature[21]');
    });
});
