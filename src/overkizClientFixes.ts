import ApiClient from 'overkiz-client/dist/ApiClient';
import { logger } from 'overkiz-client/dist/Client';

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
