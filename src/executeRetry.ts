/**
 * Retry of the HTTP request that starts an execution (POST /exec/apply).
 *
 * The Overkiz / Cozytouch cloud sometimes answers this request with a gateway
 * error (502 Bad Gateway, 503, 504) or drops the connection for a few seconds.
 * The command then never reaches the box: without a retry the zone stays in its
 * old state while HomeKit shows the new one.
 *
 * Only failures where the cloud did not handle the request are retried. Every
 * command the plugin sends sets a value (mode, on/off, setpoint), so the rare
 * case where the cloud ran the command despite answering with an error only sends
 * the same value twice, which is harmless.
 */

export interface IExecuteRetryOptions {
    /** Waits before each new attempt, in ms. Its length is the number of retries. */
    delays: ReadonlyArray<number>;
    /** Called before each retry, for logging. */
    onRetry?: (error: unknown, attempt: number, delay: number) => void;
    /** Injected for tests. */
    wait?: (ms: number) => Promise<void>;
}

// Short waits: the whole sequence must stay close to the time HomeKit waits
// for an answer, so that a failure can still be reported on the tile.
export const ExecuteRetryDelays: ReadonlyArray<number> = [500, 1_000, 2_000];

const TransientHttpStatus = /^Error (502|503|504)\b/;
const TransientNetworkError = new RegExp([
    'ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
    'socket hang up', 'timeout of \\d+ms exceeded', 'Network Error',
].join('|'), 'i');

function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return typeof error === 'string' ? error : '';
}

/**
 * True when the request that starts an execution failed before the cloud
 * handled it: a gateway error (502, 503, 504) or a network error.
 *
 * overkiz-client turns an HTTP error into the message `Error <status> ...`
 * and a network error into the axios message, then wraps it in an
 * ExecutionError (an Error whose message is that text).
 */
export function isTransientExecuteError(error: unknown): boolean {
    const message = errorMessage(error);
    return TransientHttpStatus.test(message) || TransientNetworkError.test(message);
}

const defaultWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function executeWithRetry<TResult>(
    execute: () => Promise<TResult>,
    options: IExecuteRetryOptions,
): Promise<TResult> {
    const wait = options.wait ?? defaultWait;
    for (let attempt = 0; ; attempt++) {
        try {
            return await execute();
        } catch (error) {
            if (attempt >= options.delays.length || !isTransientExecuteError(error)) {
                throw error;
            }
            const delay = options.delays[attempt];
            options.onRetry?.(error, attempt + 1, delay);
            await wait(delay);
        }
    }
}
