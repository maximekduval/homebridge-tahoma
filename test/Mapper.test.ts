import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { Command, ExecutionState } from 'overkiz-client';
import Mapper from '../src/Mapper';
import { FakePlatform, FakeDevice } from './helpers';

/** Concrete mapper exposing the protected command layer for testing. */
class TestMapper extends Mapper {
    protected registerMainService(): any {
        return undefined;
    }

    protected onStateChanged(): void {
        // no-op
    }

    public exec(commands: Command | Command[], standalone = false) {
        return this.executeCommands(commands, standalone);
    }
}

function makeMapper(device = new FakeDevice()) {
    const platform = new FakePlatform();
    const mapper = new TestMapper(platform as any, {} as any, device as any);
    return { platform, device, mapper };
}

describe('Mapper.executeCommands — command batching', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('coalesces commands issued within the 100ms window into a single execution', async () => {
        const { platform, mapper } = makeMapper();

        const p1 = mapper.exec(new Command('a'));
        const p2 = mapper.exec(new Command('b'));

        await vi.advanceTimersByTimeAsync(100);
        const [a1, a2] = await Promise.all([p1, p2]);

        // Both calls resolve to the same Action and trigger one execution.
        expect(a1).toBe(a2);
        expect(platform.executeAction).toHaveBeenCalledTimes(1);
    });

    // C0 fixed: a second distinct command sent to the same device within the
    // batch window must be merged into the action (was silently dropped by the
    // buggy overkiz-client Action.addCommands).
    it('merges a second distinct command into the batched action', async () => {
        const { mapper } = makeMapper();

        const p1 = mapper.exec(new Command('a'));
        const p2 = mapper.exec(new Command('b'));
        await vi.advanceTimersByTimeAsync(100);
        const [a1] = await Promise.all([p1, p2]);

        expect(a1.commands.map((c) => c.name)).toEqual(['a', 'b']);
    });

    it('replaces parameters when the same command is issued twice in the window', async () => {
        const { mapper } = makeMapper();

        const p1 = mapper.exec(new Command('setClosure', 30));
        const p2 = mapper.exec(new Command('setClosure', 70));
        await vi.advanceTimersByTimeAsync(100);
        const [a1] = await Promise.all([p1, p2]);

        expect(a1.commands).toHaveLength(1);
        expect(a1.commands[0].parameters).toEqual([70]);
    });

    it('starts a fresh execution once the previous one has been flushed', async () => {
        const { platform, mapper } = makeMapper();

        const p1 = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        await p1;

        const p2 = mapper.exec(new Command('b'));
        await vi.advanceTimersByTimeAsync(100);
        await p2;

        expect(platform.executeAction).toHaveBeenCalledTimes(2);
    });

    it('rejects with a communication failure when executeAction throws', async () => {
        const { platform, mapper } = makeMapper();
        platform.executeAction.mockRejectedValueOnce(new Error('network down'));

        const p = mapper.exec(new Command('a'));
        const assertion = expect(p).rejects.toBeDefined();
        await vi.advanceTimersByTimeAsync(100);
        await assertion;
    });

    it('throws RESOURCE_DOES_NOT_EXIST when given no commands', async () => {
        const { mapper } = makeMapper();
        await expect(mapper.exec([])).rejects.toBeDefined();
    });
});

describe('Mapper.executeCommands — update listeners (C1)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('emits update events to a per-call listener', async () => {
        const { mapper } = makeMapper();

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;

        const seen: string[] = [];
        action.on('update', (state: string) => seen.push(state));
        action.emit('update', ExecutionState.COMPLETED, {});

        expect(seen).toEqual([ExecutionState.COMPLETED]);
    });

    it('does not cap listeners on the shared batched action (no leak warning)', async () => {
        const { mapper } = makeMapper();

        const promises = [mapper.exec(new Command('a')), mapper.exec(new Command('b')), mapper.exec(new Command('c'))];
        await vi.advanceTimersByTimeAsync(100);
        const actions = await Promise.all(promises);
        actions.forEach((a) => a.on('update', () => undefined));

        expect(actions[0]).toBe(actions[1]);
        // maxListeners(0) means unlimited — many batched callers won't trip the
        // EventEmitter leak warning.
        expect(actions[0].getMaxListeners()).toBe(0);
    });
});

describe('Mapper.isIdle — in-flight tracking (C2)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('reports non-idle synchronously, before the execId is known', async () => {
        const { mapper } = makeMapper();

        // A command was just issued; the execution has not even been POSTed yet,
        // so the client pool is empty — but the mapper must still report busy so
        // a stale state echo cannot overwrite the new value.
        const p = mapper.exec(new Command('a'));
        expect(mapper.isIdle).toBe(false);

        await vi.advanceTimersByTimeAsync(100);
        await p;
        expect(mapper.isIdle).toBe(false); // execId now in pool (mock returns true below)
    });

    it('becomes idle again after the action reaches a terminal state', async () => {
        const { platform, mapper } = makeMapper();
        // Pool no longer holds the execution once it completed.
        platform.client.hasExecution.mockReturnValue(false);

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;
        expect(mapper.isIdle).toBe(false);

        action.emit('update', ExecutionState.COMPLETED, {});
        expect(mapper.isIdle).toBe(true);
    });

    it('releases the in-flight slot when the execution fails to start', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);
        platform.executeAction.mockRejectedValueOnce(new Error('network down'));

        const p = mapper.exec(new Command('a'));
        const assertion = expect(p).rejects.toBeDefined();
        await vi.advanceTimersByTimeAsync(100);
        await assertion;

        expect(mapper.isIdle).toBe(true);
    });

    it('stays busy until a TIMED_OUT terminal arrives', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;
        expect(mapper.isIdle).toBe(false);

        action.emit('update', ExecutionState.TIMED_OUT, null);
        expect(mapper.isIdle).toBe(true);
    });
});

describe('Mapper.executeCommands — TIMED_OUT re-reads the states', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    async function sent(mapper: TestMapper) {
        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        return p;
    }

    async function timedOut(mapper: TestMapper) {
        (await sent(mapper)).emit('update', ExecutionState.TIMED_OUT, null);
    }

    it('reads the states back from the cloud and applies them to HomeKit', async () => {
        const device = new FakeDevice({ states: { 'core:TargetTemperatureState': 18 } });
        const { platform, mapper } = makeMapper(device);
        platform.client.hasExecution.mockReturnValue(false);
        const apply = vi.spyOn(mapper as any, 'onStatesChanged');

        await timedOut(mapper);
        await vi.advanceTimersByTimeAsync(0);

        expect(platform.resyncDeviceStates).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledWith(device.states, true);
    });

    it('does not read anything back for a command that completed', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;
        action.emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        await vi.advanceTimersByTimeAsync(0);

        expect(platform.resyncDeviceStates).not.toHaveBeenCalled();
    });

    it('does not overwrite HomeKit while a newer command of the mapper is running', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);
        const apply = vi.spyOn(mapper as any, 'onStatesChanged');

        const action = await sent(mapper);
        action.emit('update', ExecutionState.TIMED_OUT, null);
        mapper.exec(new Command('b')); // a newer command, sent before the read comes back
        await vi.advanceTimersByTimeAsync(0);

        expect(platform.resyncDeviceStates).toHaveBeenCalledTimes(1);
        expect(apply).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100); // let the pending batch go
    });

    it('keeps going when the cloud cannot be read', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);
        platform.resyncDeviceStates.mockRejectedValueOnce(new Error('Error 504'));
        const apply = vi.spyOn(mapper as any, 'onStatesChanged');

        await timedOut(mapper);
        await vi.advanceTimersByTimeAsync(0);

        expect(apply).not.toHaveBeenCalled();
        expect(mapper.isIdle).toBe(true);
        expect(platform.log.debug).toHaveBeenCalledWith(expect.any(String), 'State resync after timeout failed:', 'Error 504');
    });
});

describe('Mapper.executeCommands — NOT_TRANSMITTED is transient', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('does not settle on NOT_TRANSMITTED and does not warn about it', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;

        // NOT_TRANSMITTED is an intermediate lifecycle step, not a terminal:
        // the mapper must stay busy and must NOT log it as a warning.
        action.emit('update', ExecutionState.NOT_TRANSMITTED, { timeToNextState: 5000 });
        expect(mapper.isIdle).toBe(false);
        expect(platform.log.warn).not.toHaveBeenCalled();
    });

    it('settles when COMPLETED follows a NOT_TRANSMITTED', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;

        action.emit('update', ExecutionState.NOT_TRANSMITTED, { timeToNextState: 5000 });
        action.emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        expect(mapper.isIdle).toBe(true);
    });

    it('settles on the authoritative terminal signal timeToNextState === -1', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;

        // Even a NOT_TRANSMITTED that the gateway marks final (-1) releases the guard.
        action.emit('update', ExecutionState.NOT_TRANSMITTED, { timeToNextState: -1 });
        expect(mapper.isIdle).toBe(true);
    });

    it('releases the in-flight guard via the safety net if no terminal ever arrives', async () => {
        const { platform, mapper } = makeMapper();
        platform.client.hasExecution.mockReturnValue(false);

        const p = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        const action = await p;

        action.emit('update', ExecutionState.NOT_TRANSMITTED, { timeToNextState: 5000 });
        expect(mapper.isIdle).toBe(false);

        // Gateway connection dropped, no terminal event: the 60s safety timer frees it.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mapper.isIdle).toBe(true);
    });
});

describe('Mapper.debounce', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    class DebouncingMapper extends TestMapper {
        sent: Array<[string, unknown]> = [];
        async setA(value: unknown) {
            this.sent.push(['a', value]);
        }

        async setB(value: unknown) {
            this.sent.push(['b', value]);
        }

        a = this.debounce(this.setA, [], 1_500);
        b = this.debounce(this.setB);
    }

    it('sends only the last value written within the delay', async () => {
        const mapper = new DebouncingMapper(new FakePlatform() as any, {} as any, new FakeDevice() as any);

        await mapper.a(19);
        await vi.advanceTimersByTimeAsync(1_000);
        await mapper.a(18.5);
        await vi.advanceTimersByTimeAsync(1_499);
        expect(mapper.sent).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);

        expect(mapper.sent).toEqual([['a', 18.5]]);
    });

    it('keeps a pending value of another task', async () => {
        const mapper = new DebouncingMapper(new FakePlatform() as any, {} as any, new FakeDevice() as any);

        await mapper.a(20);
        await mapper.b(45);
        await vi.advanceTimersByTimeAsync(1_500);

        expect(mapper.sent).toEqual([['b', 45], ['a', 20]]);
    });
});

describe('Mapper.executeCommands — one execution at a time per device', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function makeSerialMapper() {
        const made = makeMapper();
        (made.mapper as any).SERIALIZE_EXECUTIONS = true;
        return made;
    }

    it('waits until the previous execution of the device has ended', async () => {
        const { platform, mapper } = makeSerialMapper();

        const first = mapper.exec(new Command('setTargetTemperature', [20.5]));
        await vi.advanceTimersByTimeAsync(100);
        const firstAction = await first;
        mapper.exec(new Command('setTargetTemperature', [18.5]));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(platform.executeAction).toHaveBeenCalledTimes(1);

        firstAction.emit('update', ExecutionState.FAILED, { failureType: 'DEVICE_DEFECT' });
        await vi.advanceTimersByTimeAsync(0);

        expect(platform.executeAction).toHaveBeenCalledTimes(2);
    });

    it('sends only the latest value written while it waits', async () => {
        const { platform, mapper } = makeSerialMapper();

        const first = mapper.exec(new Command('setTargetTemperature', [20.5]));
        await vi.advanceTimersByTimeAsync(100);
        const firstAction = await first;
        const second = mapper.exec(new Command('setTargetTemperature', [19]));
        await vi.advanceTimersByTimeAsync(1_000);
        mapper.exec(new Command('setTargetTemperature', [18.5]));
        firstAction.emit('update', ExecutionState.COMPLETED, { timeToNextState: -1 });
        const secondAction = await second;

        expect(platform.executeAction).toHaveBeenCalledTimes(2);
        expect(secondAction.commands.map((c) => c.parameters)).toEqual([[18.5]]);
    });

    it('sends anyway when the previous execution never reports its end', async () => {
        const { platform, mapper } = makeSerialMapper();

        const first = mapper.exec(new Command('a'));
        await vi.advanceTimersByTimeAsync(100);
        await first;
        mapper.exec(new Command('b'));
        await vi.advanceTimersByTimeAsync(29_000);
        expect(platform.executeAction).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_100);

        expect(platform.executeAction).toHaveBeenCalledTimes(2);
    });

    it('does not wait after an execution that never started', async () => {
        const { platform, mapper } = makeSerialMapper();
        platform.executeAction.mockRejectedValueOnce(new Error('Error 502'));

        const first = mapper.exec(new Command('a')).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(100);
        await first;
        mapper.exec(new Command('b'));
        await vi.advanceTimersByTimeAsync(100);

        expect(platform.executeAction).toHaveBeenCalledTimes(2);
    });

    it('does not wait on mappers that did not opt in', async () => {
        const { platform, mapper } = makeMapper();

        const first = mapper.exec(new Command('down'));
        await vi.advanceTimersByTimeAsync(100);
        await first;
        mapper.exec(new Command('stop'));
        await vi.advanceTimersByTimeAsync(100);

        expect(platform.executeAction).toHaveBeenCalledTimes(2);
    });
});
