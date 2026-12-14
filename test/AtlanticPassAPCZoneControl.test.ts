import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/Platform', () => ({
    Characteristics: {
        TargetHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2, AUTO: 3 },
        CurrentHeatingCoolingState: { OFF: 0, HEAT: 1, COOL: 2 },
        ConfiguredName: 'ConfiguredName',
        Name: 'Name',
        On: 'On',
    },
    Services: { Switch: 'Switch', Thermostat: 'Thermostat' },
}));

import ZoneControl from '../src/mappers/HeatingSystem/AtlanticPassAPCZoneControl';
import { FakePlatform, FakeDevice, FakeCharacteristic } from './helpers';

/** Accessory stub that hands out fake services backed by FakeCharacteristic. */
function makeAccessory() {
    const services: any[] = [];
    return {
        services,
        getService: () => undefined,
        getServiceById: () => undefined,
        removeService: vi.fn(),
        addService: (type: string, name: string, subtype?: string) => {
            const characteristics = new Map<string, FakeCharacteristic>();
            const service = {
                UUID: type,
                subtype,
                setCharacteristic: () => service,
                setPrimaryService: () => service,
                addOptionalCharacteristic: () => service,
                testCharacteristic: (c: string) => characteristics.has(c),
                getCharacteristic: (c: string) => {
                    if (!characteristics.has(c)) {
                        characteristics.set(c, new FakeCharacteristic(String(c)));
                    }
                    return characteristics.get(c);
                },
            };
            services.push(service);
            return service;
        },
    };
}

function makeZoneControl(states: Record<string, unknown>) {
    const platform = new FakePlatform();
    const device = new FakeDevice({ widgetName: 'AtlanticPassAPCZoneControl', states });
    const accessory = makeAccessory();
    const mapper = new ZoneControl(platform as any, accessory as any, device as any) as any;
    const services = mapper.registerServices();
    const switches = Object.fromEntries(
        mapper.MODE_SWITCHES.map((s: any) => [s.subtype, s.on as FakeCharacteristic]),
    ) as Record<string, FakeCharacteristic>;
    return { platform, device, mapper, services, switches };
}

/** The switches that are on. */
function onSwitches(switches: Record<string, FakeCharacteristic>) {
    return Object.keys(switches).filter((k) => switches[k].value === true);
}

describe('AtlanticPassAPCZoneControl services', () => {
    it('exposes one switch per mode and no thermostat', () => {
        const { services } = makeZoneControl({});
        expect(services.map((s: any) => [s.UUID, s.subtype])).toEqual([
            ['Switch', 'heating'],
            ['Switch', 'cooling'],
            ['Switch', 'auto'],
            ['Switch', 'dehumidifier'],
        ]);
    });
});

describe('AtlanticPassAPCZoneControl switch names', () => {
    it('names each switch with ConfiguredName, which the Home app shows', () => {
        const { services } = makeZoneControl({});
        expect(services.map((s: any) => s.getCharacteristic('ConfiguredName').value)).toEqual([
            'Chauffage', 'Climatisation', 'Auto', 'Déshumidification',
        ]);
    });

    it('keeps a name given in the Home app', () => {
        const { mapper, services } = makeZoneControl({});
        services[0].getCharacteristic('ConfiguredName').updateValue('Mon chauffage');
        mapper.accessory.getServiceById = (_t: string, subtype: string) =>
            services.find((s: any) => s.subtype === subtype);
        mapper.registerServices();
        expect(services[0].getCharacteristic('ConfiguredName').value).toBe('Mon chauffage');
    });
});

describe('AtlanticPassAPCZoneControl.computeStates', () => {
    it.each([
        [{ 'io:PassAPCOperatingModeState': 'heating' }, ['heating']],
        [{ 'io:PassAPCOperatingModeState': 'cooling' }, ['cooling']],
        [{ 'io:PassAPCOperatingModeState': 'drying' }, ['dehumidifier']],
        [{ 'io:PassAPCOperatingModeState': 'auto' }, ['auto']],
        [{ 'io:PassAPCOperatingModeState': 'cooling', 'core:HeatingCoolingAutoSwitchState': 'on' }, ['auto']],
        [{ 'io:PassAPCOperatingModeState': 'stop' }, []],
    ])('shows %j as %j', (states, expected) => {
        const { mapper, switches } = makeZoneControl(states);
        mapper.computeStates();
        expect(onSwitches(switches)).toEqual(expected);
    });

    it('moves from drying back to heating', () => {
        const { mapper, device, switches } = makeZoneControl({ 'io:PassAPCOperatingModeState': 'drying' });
        mapper.computeStates();
        device.set('io:PassAPCOperatingModeState', 'heating');
        mapper.computeStates();
        expect(onSwitches(switches)).toEqual(['heating']);
    });

    it('leaves the switches alone for an unknown mode', () => {
        const { mapper, switches } = makeZoneControl({ 'io:PassAPCOperatingModeState': 'heating' });
        mapper.computeStates();
        mapper.device.set('io:PassAPCOperatingModeState', 'unknown');
        mapper.computeStates();
        expect(onSwitches(switches)).toEqual(['heating']);
    });
});

describe('AtlanticPassAPCZoneControl mode commands', () => {
    const sent = (mapper: any, mode: string) =>
        mapper.getTargetStateCommands(mode).map((c: any) => [c.name, c.parameters]);

    it('turns the auto switch off for a fixed mode', () => {
        const { mapper } = makeZoneControl({});
        expect(sent(mapper, 'heating')).toEqual([
            ['setPassAPCOperatingMode', ['heating']],
            ['setHeatingCoolingAutoSwitch', ['off']],
        ]);
        expect(sent(mapper, 'cooling')).toEqual([
            ['setPassAPCOperatingMode', ['cooling']],
            ['setHeatingCoolingAutoSwitch', ['off']],
        ]);
        expect(sent(mapper, 'drying')).toEqual([
            ['setPassAPCOperatingMode', ['drying']],
            ['setHeatingCoolingAutoSwitch', ['off']],
        ]);
    });

    it('selects auto with the heating/cooling auto switch', () => {
        const { mapper } = makeZoneControl({});
        expect(sent(mapper, 'auto')).toEqual([
            ['setPassAPCOperatingMode', ['heating']],
            ['setHeatingCoolingAutoSwitch', ['on']],
        ]);
    });

    it('stops the system', () => {
        const { mapper } = makeZoneControl({});
        expect(sent(mapper, 'stop')).toEqual([['setPassAPCOperatingMode', ['stop']]]);
    });
});

describe('AtlanticPassAPCZoneControl switches', () => {
    it('turning a switch on selects its mode and turns the others off', async () => {
        const { mapper, switches } = makeZoneControl({ 'io:PassAPCOperatingModeState': 'heating' });
        mapper.computeStates();
        const setTargetState = vi.spyOn(mapper, 'setTargetState').mockResolvedValue(undefined);
        await switches.cooling.emitSet(true);
        expect(setTargetState).toHaveBeenCalledWith('cooling');
        expect(onSwitches(switches)).toEqual(['cooling']);
    });

    it('turning the active switch off stops the system', async () => {
        const { mapper, switches } = makeZoneControl({ 'io:PassAPCOperatingModeState': 'drying' });
        mapper.computeStates();
        const setTargetState = vi.spyOn(mapper, 'setTargetState').mockResolvedValue(undefined);
        await switches.dehumidifier.emitSet(false);
        expect(setTargetState).toHaveBeenCalledWith('stop');
        expect(onSwitches(switches)).toEqual([]);
    });

    it('shows the mode of the device again when the command fails', async () => {
        const { mapper, switches } = makeZoneControl({ 'io:PassAPCOperatingModeState': 'heating' });
        mapper.computeStates();
        vi.spyOn(mapper, 'executeCommands').mockRejectedValue(new Error('cloud down'));
        await expect(switches.cooling.emitSet(true)).rejects.toBeDefined();
        expect(onSwitches(switches)).toEqual(['heating']);
    });
});
