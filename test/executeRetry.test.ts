import { describe, it, expect, vi } from 'vitest';
import { executeWithRetry, isTransientExecuteError } from '../src/executeRetry';

// overkiz-client wraps the request error in an ExecutionError: an Error whose
// message is "Error <status> ..." for an HTTP error, the axios message otherwise.
const executionError = (message: string) => new Error(message);

describe('isTransientExecuteError', () => {
    it('retries gateway errors from the cloud', () => {
        expect(isTransientExecuteError(executionError('Error 502'))).toBe(true);
        expect(isTransientExecuteError(executionError('Error 503 Service Unavailable'))).toBe(true);
        expect(isTransientExecuteError(executionError('Error 504'))).toBe(true);
    });

    it('retries network errors', () => {
        expect(isTransientExecuteError(executionError('read ECONNRESET'))).toBe(true);
        expect(isTransientExecuteError(executionError('socket hang up'))).toBe(true);
        expect(isTransientExecuteError(executionError('timeout of 30000ms exceeded'))).toBe(true);
    });

    it('does not retry errors where the cloud refused the command', () => {
        expect(isTransientExecuteError(executionError('Error 400 Invalid command (UNSPECIFIED_ERROR)'))).toBe(false);
        expect(isTransientExecuteError(executionError('Error 401'))).toBe(false);
        expect(isTransientExecuteError(executionError('Error 429 (QUOTA_EXCEEDED)'))).toBe(false);
        expect(isTransientExecuteError(executionError('Error 5020'))).toBe(false);
        expect(isTransientExecuteError(undefined)).toBe(false);
    });
});

describe('executeWithRetry', () => {
    const wait = vi.fn().mockResolvedValue(undefined);

    it('sends the execution again after a 502, and returns its id', async () => {
        const execute = vi.fn()
            .mockRejectedValueOnce(executionError('Error 502'))
            .mockResolvedValueOnce('exec-2');
        const onRetry = vi.fn();

        await expect(executeWithRetry(execute, { delays: [500, 1_000], onRetry, wait })).resolves.toBe('exec-2');

        expect(execute).toHaveBeenCalledTimes(2);
        expect(onRetry).toHaveBeenCalledWith(expect.any(Error), 1, 500);
    });

    it('gives up after the last retry with the last error', async () => {
        const execute = vi.fn().mockRejectedValue(executionError('Error 502'));

        await expect(executeWithRetry(execute, { delays: [500, 1_000], wait })).rejects.toThrow('Error 502');

        expect(execute).toHaveBeenCalledTimes(3);
    });

    it('does not retry an error the cloud answered on purpose', async () => {
        const execute = vi.fn().mockRejectedValue(executionError('Error 400 Invalid command'));

        await expect(executeWithRetry(execute, { delays: [500], wait })).rejects.toThrow('Error 400');

        expect(execute).toHaveBeenCalledTimes(1);
    });
});
