import { describe, it, expect, beforeAll, vi } from 'vitest';
import * as ClientModule from 'overkiz-client/dist/Client';
import ApiClient from 'overkiz-client/dist/ApiClient';
import { FakeLogger } from './helpers';
import { applyOverkizClientFixes, applyOverkizPollingFixes, PollingErrorMaxWait } from '../src/overkizClientFixes';

// These tests run against the installed overkiz-client, with the fixes the
// plugin applies when it loads (src/overkizClientFixes.ts).

type FakeResponse = { status: number; data: unknown };

class CountingApiClient extends ApiClient {
    logins = 0;
    constructor(responses: FakeResponse[]) {
        super();
        this.setCredentials('user', 'password');
        this.client.defaults.adapter = async (config: any) => {
            const next = responses.shift();
            if (!next) {
                throw new Error('No more fake responses');
            }
            const response: any = { ...next, statusText: '', headers: {}, config, request: {} };
            if (next.status >= 400) {
                const error: any = new Error('Request failed with status code ' + next.status);
                error.isAxiosError = true;
                error.response = response;
                error.config = config;
                throw error;
            }
            return response;
        };
    }

    protected async authenticate() {
        this.logins++;
    }
}

beforeAll(() => {
    // The request interceptor logs through the module-level logger, which the
    // real Client sets in its constructor.
    (ClientModule as any).logger = new FakeLogger();
    applyOverkizClientFixes();
    applyOverkizClientFixes(); // a second call must not wrap request() twice
});

describe('overkiz-client ApiClient', () => {
    it('logs in again and retries once on 429 QUOTA_EXCEEDED', async () => {
        const api = new CountingApiClient([
            { status: 429, data: { errorCode: 'QUOTA_EXCEEDED', error: 'Quota exceeded' } },
            { status: 200, data: { ok: true } },
        ]);
        await expect(api.get('/setup')).resolves.toEqual({ ok: true });
        expect(api.logins).toBe(2);
    });

    it('does not retry a second 429 QUOTA_EXCEEDED in a row', async () => {
        const api = new CountingApiClient([
            { status: 429, data: { errorCode: 'QUOTA_EXCEEDED' } },
            { status: 429, data: { errorCode: 'QUOTA_EXCEEDED' } },
            { status: 200, data: { ok: true } },
        ]);
        await expect(api.get('/setup')).rejects.toBe('Error 429 (QUOTA_EXCEEDED)');
        expect(api.logins).toBe(2);
    });

    it('does not log in again on another 429', async () => {
        const api = new CountingApiClient([
            { status: 429, data: { errorCode: 'TOO_MANY_REQUESTS' } },
        ]);
        await expect(api.get('/setup')).rejects.toBe('Error 429 (TOO_MANY_REQUESTS)');
        expect(api.logins).toBe(1);
    });

    it('still logs in again and retries once on 401 after a session expiry', async () => {
        const api = new CountingApiClient([
            { status: 200, data: { ok: true } },
            { status: 401, data: { errorCode: 'RESOURCE_ACCESS_DENIED' } },
            { status: 200, data: { ok: 'again' } },
        ]);
        await api.get('/setup');
        await expect(api.get('/setup')).resolves.toEqual({ ok: 'again' });
        expect(api.logins).toBe(2);
    });

    it('logs in again and retries once when the cloud answers 502 (session pinned to a dead server)', async () => {
        const api = new CountingApiClient([
            { status: 200, data: { ok: true } },
            { status: 502, data: '' },
            { status: 200, data: { ok: 'new session' } },
        ]);
        await api.get('/setup');
        await expect(api.post('/exec/apply', {})).resolves.toEqual({ ok: 'new session' });
        expect(api.logins).toBe(2);
    });

    it('does not retry a second 502 in a row', async () => {
        const api = new CountingApiClient([
            { status: 502, data: '' },
            { status: 502, data: '' },
        ]);
        await expect(api.post('/exec/apply', {})).rejects.toBe('Error 502');
        expect(api.logins).toBe(2);
    });

    it('logs in again on a gateway error at most once a minute', async () => {
        const api = new CountingApiClient([
            { status: 503, data: '' },
            { status: 200, data: { ok: true } },
            { status: 504, data: '' },
        ]);
        await api.get('/setup');
        await expect(api.get('/setup')).rejects.toBe('Error 504');
        expect(api.logins).toBe(2);
    });

    it('does not log in again on a 500', async () => {
        const api = new CountingApiClient([
            { status: 500, data: '' },
        ]);
        await expect(api.get('/setup')).rejects.toBe('Error 500');
        expect(api.logins).toBe(1);
    });

    it('does not log in again on a 502 of a request that must not reconnect (event polling)', async () => {
        const api = new CountingApiClient([
            { status: 502, data: '' },
        ]);
        await expect(api.post('/events/1/fetch', undefined, false)).rejects.toBe('Error 502');
        expect(api.logins).toBe(1);
    });
});

describe('applyOverkizClientFixes on an install that still carries the former patch', () => {
    // Stands for an ApiClient whose request() was patched by patch-package: it
    // already logs in again itself, the wrapper must not do it a second time.
    function patchedClass(answers: string[]) {
        return class {
            logins = 0;
            connectPromise?: Promise<void>;
            isAuthenticated = true;
            lastGatewayRelogin?: number;
            emit() {
                this.logins++;
                return true;
            }
            async request(_options: unknown, reconnect?: boolean): Promise<unknown> {
                const answer = answers.shift();
                // Mentions of QUOTA_EXCEEDED and lastGatewayRelogin, as in the patched source.
                if (answer && reconnect && answer !== 'QUOTA_EXCEEDED lastGatewayRelogin') {
                    this.emit();
                    return this.request(_options, false);
                }
                throw answer;
            }
        };
    }

    it('lets the patched request handle a 502 on its own', async () => {
        const Patched = patchedClass(['Error 502', 'Error 502']);
        applyOverkizClientFixes(Patched);
        const api: any = new Patched();
        await expect(api.request({}, true)).rejects.toBe('Error 502');
        expect(api.logins).toBe(1);
    });
});

describe('overkiz-client event polling after errors', () => {
    beforeAll(() => {
        applyOverkizPollingFixes();
        applyOverkizPollingFixes(); // a second call must not wrap twice
    });

    function makeClient() {
        const client: any = new ClientModule.default(new FakeLogger() as any, { service: 'cozytouch' });
        client.eventPollingPeriod = 5;
        return client;
    }

    it('waits at most 60 s after repeated polling errors (was 160 s and growing)', async () => {
        vi.useFakeTimers();
        try {
            const client = makeClient();
            client.pollingBackoff = true;
            client.pollingErrorLockDuration = 160;
            let done = false;
            client.delay(160_000).then(() => done = true);

            await vi.advanceTimersByTimeAsync(PollingErrorMaxWait - 1);
            expect(done).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(done).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not wait after a 401: polling is stopped until the new login', async () => {
        vi.useFakeTimers();
        try {
            const client = makeClient();
            client.pollingBackoff = true;
            client.pollingErrorLockDuration = 160;
            client.eventPollingPeriod = 0;
            let done = false;
            client.delay(160_000).then(() => done = true);
            await vi.advanceTimersByTimeAsync(0);
            expect(done).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('ends the wait when a command is sent, so that its result is fetched', async () => {
        vi.useFakeTimers();
        try {
            const client = makeClient();
            client.api.post = vi.fn().mockResolvedValue({ execId: 'exec-1' });
            client.setPollingTaskPeriod = vi.fn();
            client.pollingBackoff = true;
            client.pollingErrorLockDuration = 40;
            let done = false;
            client.delay(40_000).then(() => done = true);

            await expect(client.execute('apply', {})).resolves.toBe('exec-1');
            await vi.advanceTimersByTimeAsync(0);
            expect(done).toBe(true);
        } finally {
            vi.clearAllTimers();
            vi.useRealTimers();
        }
    });

    it('leaves the other waits alone', async () => {
        vi.useFakeTimers();
        try {
            const client = makeClient();
            client.pollingBackoff = true;
            client.pollingErrorLockDuration = 160;
            let done = false;
            client.delay(10_000).then(() => done = true);
            await vi.advanceTimersByTimeAsync(9_999);
            expect(done).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(done).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('holds the poller 60 s at most, end to end through fetchEvents', async () => {
        vi.useFakeTimers();
        try {
            const client = makeClient();
            client.listenerId = 'listener-1';
            client.pollingErrorLockDuration = 160;
            client.api.post = vi.fn().mockRejectedValueOnce('Error 503 Service unavailable');
            client.registerListener = vi.fn();
            let done = false;
            client.fetchEvents().then(() => done = true);

            await vi.advanceTimersByTimeAsync(PollingErrorMaxWait);
            expect(done).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('applyOverkizSensorFixes', () => {
    it('attaches the energy meter of a water heater to the water heater of the same address', async () => {
        const { applyOverkizSensorFixes } = await import('../src/overkizClientFixes');
        const Device = (await import('overkiz-client/dist/models/Device')).default;
        applyOverkizSensorFixes(Device);
        const make = (deviceURL: string, controllableName: string, uiClass: string) =>
            Object.assign(new Device(), { deviceURL, controllableName, definition: { uiClass, widgetName: '', commands: [] } });
        const heater = make('io://0000-0000-0000/1111111', 'io:SomeDHWComponent', 'WaterHeatingSystem');
        const meter = make('io://0000-0000-0000/1111111#2', 'io:DHWCumulatedElectricalEnergyConsumptionIOSystemDeviceSensor', 'ElectricitySensor');
        const otherHeater = make('io://0000-0000-0000/2222222', 'io:SomeDHWComponent', 'WaterHeatingSystem');
        const zone = make('io://0000-0000-0000/1111111', 'io:SomeZone', 'HeatingSystem');
        expect(meter.isSensorOf(heater)).toBe(true);
        expect(meter.isSensorOf(otherHeater)).toBe(false);
        expect(meter.isSensorOf(zone)).toBe(false);
        // Other sensors keep the library's rules.
        const towelMeter = make('io://0000-0000-0000/3333333#2', 'io:CumulatedElectricalEnergyConsumptionIOSystemDeviceSensor', 'ElectricitySensor');
        expect(towelMeter.isSensorOf(heater)).toBe(false);
    });
});
