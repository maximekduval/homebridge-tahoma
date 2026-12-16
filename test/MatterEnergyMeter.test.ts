import { describe, it, expect, vi } from 'vitest';
import { MatterEnergyMeter, MatterApi } from '../src/matter/MatterEnergyMeter';
import { FakeLogger } from './helpers';

class InvalidAction extends Error {}

function makeMatter() {
    const matter = {
        uuid: { generate: (data: string) => 'uuid-' + data },
        deviceTypes: { OnOffOutlet: 'outlet-type' },
        status: { InvalidAction },
        registerPlatformAccessories: vi.fn().mockResolvedValue(undefined),
        unregisterPlatformAccessories: vi.fn().mockResolvedValue(undefined),
        updateAccessoryState: vi.fn().mockResolvedValue(undefined),
    };
    return matter;
}

const INFO = { id: 'io://1/1:energy', displayName: 'Water heater Energy', manufacturer: 'M', model: 'X', serialNumber: '1' };

describe('Matter energy meter', () => {
    it('registers an outlet with the readings received before, in mW and mWh', async () => {
        const matter = makeMatter();
        const meter = new MatterEnergyMeter(matter as unknown as MatterApi, new FakeLogger() as any, 'plugin', 'Platform', INFO);
        meter.update({ energy: 2557372, power: 396, running: true });
        await meter.register();
        const [plugin, platform, [accessory]] = matter.registerPlatformAccessories.mock.calls[0];
        expect([plugin, platform]).toEqual(['plugin', 'Platform']);
        expect(accessory.UUID).toBe('uuid-io://1/1:energy');
        expect(accessory.deviceType).toBe('outlet-type');
        expect(accessory.clusters).toEqual({
            onOff: { onOff: true },
            electricalPowerMeasurement: { activePower: 396000 },
            electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 2557372000 } },
        });
        // The cached state of a restored accessory is replaced by the current one.
        expect(matter.updateAccessoryState).toHaveBeenCalledWith('uuid-io://1/1:energy', 'electricalPowerMeasurement', { activePower: 396000 });
    });

    it('sends only what changed once registered', async () => {
        const matter = makeMatter();
        const meter = new MatterEnergyMeter(matter as unknown as MatterApi, new FakeLogger() as any, 'plugin', 'Platform', INFO);
        await meter.register();
        matter.updateAccessoryState.mockClear();
        meter.update({ power: 0, running: false });
        await Promise.resolve();
        expect(matter.updateAccessoryState.mock.calls).toEqual([
            ['uuid-io://1/1:energy', 'onOff', { onOff: false }],
            ['uuid-io://1/1:energy', 'electricalPowerMeasurement', { activePower: 0 }],
        ]);
    });

    it('can not be switched from the Home app', async () => {
        const matter = makeMatter();
        const meter = new MatterEnergyMeter(matter as unknown as MatterApi, new FakeLogger() as any, 'plugin', 'Platform', INFO);
        await meter.register();
        const [, , [accessory]] = matter.registerPlatformAccessories.mock.calls[0];
        expect(() => accessory.handlers.onOff.on()).toThrow(InvalidAction);
        expect(() => accessory.handlers.onOff.off()).toThrow(InvalidAction);
    });

    it('logs a failed registration and sends nothing', async () => {
        const matter = makeMatter();
        matter.registerPlatformAccessories.mockRejectedValue(new Error('Matter server not started'));
        const log = new FakeLogger();
        const meter = new MatterEnergyMeter(matter as unknown as MatterApi, log as any, 'plugin', 'Platform', INFO);
        await meter.register();
        meter.update({ power: 400 });
        expect(matter.updateAccessoryState).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalled();
    });
});
