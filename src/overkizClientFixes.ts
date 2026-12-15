import ApiClient from 'overkiz-client/dist/ApiClient';
import OverkizClient, { logger } from 'overkiz-client/dist/Client';
import Device from 'overkiz-client/dist/models/Device';

/**
 * Fixes to overkiz-client's ApiClient, applied when the plugin loads.
 *
 * They used to be applied at install time with patch-package, which edits the
 * installed library and remembers which patch it applied. When a new plugin
 * version changed the patch but kept the same overkiz-client version, npm did
 * not download the library again and patch-package refused to apply the new
 * patch over the old one ("The patches for overkiz-client have changed"),
 * which made the update fail. Wrapping the method at runtime has no such
 * state: each plugin version brings its own fixes.
 *
 * Both fixes force a new login and send the request once more:
 *  - 429 QUOTA_EXCEEDED: the quota is tied to the login session, a new login
 *    clears it (same effect as restarting the plugin).
 *  - 502, 503, 504: the cloud pins a session (JSESSIONID cookie) to one of its
 *    servers. When that server goes down, every request of the session gets a
 *    gateway error, for hours, while a new login lands on a healthy server.
 *    At most once a minute, so that a real outage does not turn into a series
 *    of logins.
 * Only for requests made with reconnect = true, like the library's own 401
 * handling: event polling passes false and is left alone.
 */

export const GatewayReloginInterval = 60_000;

const QuotaExceeded = /^Error 429\b.*\(QUOTA_EXCEEDED\)/;
const GatewayError = /^Error (502|503|504)\b/;

const Applied = Symbol.for('homebridge-tahoma-mk.overkizClientFixes');

interface IApiClientInternals {
    connectPromise?: Promise<void>;
    isAuthenticated?: boolean;
    lastGatewayRelogin?: number;
    emit(event: string): boolean;
}

type TRequest = (this: IApiClientInternals, options: unknown, reconnect?: boolean) => Promise<unknown>;

function forceRelogin(client: IApiClientInternals) {
    client.connectPromise = undefined;
    client.isAuthenticated = false;
    client.emit('disconnect');
}

export function applyOverkizClientFixes(target: { prototype: object } = ApiClient) {
    const prototype = target.prototype as { request: TRequest; [Applied]?: boolean };
    if (prototype[Applied]) {
        return;
    }
    prototype[Applied] = true;

    const request = prototype.request;
    // An install that still carries the former patch-package patches already
    // handles these cases inside request(): don't do it a second time.
    const source = request.toString();
    const handlesQuota = source.includes('QUOTA_EXCEEDED');
    const handlesGateway = source.includes('lastGatewayRelogin');

    prototype.request = async function (this: IApiClientInternals, options: unknown, reconnect?: boolean) {
        try {
            return await request.call(this, options, reconnect);
        } catch (error) {
            if (!reconnect || typeof error !== 'string') {
                throw error;
            }
            if (!handlesQuota && QuotaExceeded.test(error)) {
                logger?.debug('Quota exceeded, forcing re-login:', error);
                forceRelogin(this);
                return request.call(this, options, false);
            }
            if (!handlesGateway && GatewayError.test(error)
                && Date.now() - (this.lastGatewayRelogin ?? 0) > GatewayReloginInterval) {
                this.lastGatewayRelogin = Date.now();
                logger?.warn(error + ' from the cloud, logging in again');
                forceRelogin(this);
                return request.call(this, options, false);
            }
            throw error;
        }
    };
}

/**
 * Fixes to overkiz-client's event polling (Client), which brings the results of
 * the commands. When polling fails, the library waits before the next try, and
 * doubles that wait at each failure with no limit: after a network outage
 * (4 x EAI_AGAIN) followed by a 401, it waited 160 s while holding the poller.
 * The commands sent right after the outage got no result during that time and
 * ended TIMED_OUT after 2 minutes.
 *
 *  - The wait is capped at PollingErrorMaxWait.
 *  - After a 401 (session expired) there is no wait: the session is gone, the
 *    library has stopped polling and registers a new listener next, which logs
 *    in again at once.
 *  - A command sent while the poller waits ends the wait, so that its result
 *    is fetched as soon as the cloud answers again.
 *
 * Commands themselves already wait for the new login: every request waits for
 * the pending login before it is sent (ApiClient.connect).
 */

export const PollingErrorMaxWait = 60_000;

const PollingApplied = Symbol.for('homebridge-tahoma-mk.overkizPollingFixes');

interface IClientInternals {
    eventPollingPeriod?: number;
    pollingErrorLockDuration?: number;
    pollingBackoff?: boolean;
    wakePoller?: () => void;
}

type TClientMethod = (this: IClientInternals, ...args: Array<unknown>) => Promise<unknown>;

export function applyOverkizPollingFixes(target: { prototype: object } = OverkizClient) {
    const prototype = target.prototype as Record<string, TClientMethod> & { [PollingApplied]?: boolean };
    if (prototype[PollingApplied] || typeof prototype.fetchEvents !== 'function' || typeof prototype.delay !== 'function') {
        return;
    }
    prototype[PollingApplied] = true;

    const fetchEvents = prototype.fetchEvents;
    const delay = prototype.delay;
    const execute = prototype.execute;

    prototype.fetchEvents = async function (this: IClientInternals, ...args) {
        this.pollingBackoff = true;
        try {
            return await fetchEvents.apply(this, args);
        } finally {
            this.pollingBackoff = false;
        }
    };

    prototype.delay = function (this: IClientInternals, duration) {
        // Only the wait fetchEvents makes after a polling error, not the others
        // (execute waits 10 s when the execution queue is full).
        const isPollingBackoff = this.pollingBackoff
            && duration === (this.pollingErrorLockDuration ?? 0) * 1000;
        if (!isPollingBackoff) {
            return delay.call(this, duration);
        }
        if (this.eventPollingPeriod === 0) {
            // Disconnected (401): polling is stopped until the new login.
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                if (this.wakePoller === done) {
                    this.wakePoller = undefined;
                }
                resolve();
            };
            const timer = setTimeout(done, Math.min(Number(duration), PollingErrorMaxWait));
            this.wakePoller = done;
        });
    };

    if (typeof execute === 'function') {
        prototype.execute = async function (this: IClientInternals, ...args) {
            const execId = await execute.apply(this, args);
            this.wakePoller?.();
            return execId;
        };
    }
}

const SensorApplied = Symbol.for('homebridge-tahoma-mk.overkizSensorFixes');

/**
 * Sensors that overkiz-client does not attach to their device. Each one is
 * then a device of its own, which no mapper exposes, instead of feeding the
 * device it measures (states of `device.sensors` reach the device's mapper).
 *
 *  - Energy meter of Atlantic / Thermor heat pump water heaters: attached to
 *    the water heater of the same address (component #1).
 */
export const ExtraSensorOf: Record<string, (sensor: IDeviceLike, device: IDeviceLike) => boolean> = {
    'io:DHWCumulatedElectricalEnergyConsumptionIOSystemDeviceSensor': (sensor, device) =>
        device.definition?.uiClass === 'WaterHeatingSystem' && baseUrl(sensor) === baseUrl(device),
};

interface IDeviceLike {
    controllableName: string;
    deviceURL: string;
    definition?: { uiClass?: string };
}

function baseUrl(device: IDeviceLike) {
    return device.deviceURL.split('#')[0];
}

export function applyOverkizSensorFixes(target: { prototype: object } = Device) {
    const prototype = target.prototype as { isSensorOf: (device: IDeviceLike) => boolean | undefined; [SensorApplied]?: boolean };
    if (prototype[SensorApplied] || typeof prototype.isSensorOf !== 'function') {
        return;
    }
    prototype[SensorApplied] = true;
    const isSensorOf = prototype.isSensorOf;
    prototype.isSensorOf = function (this: IDeviceLike, device: IDeviceLike) {
        const extra = ExtraSensorOf[this.controllableName];
        return extra ? extra(this, device) : isSensorOf.call(this, device);
    };
}
