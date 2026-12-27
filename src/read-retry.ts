import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { GatewayError } from './errors.js';

// Only scoped to saved reads. Never cancel a shared login or a write's verification.
export const readSignal = new AsyncLocalStorage<AbortSignal>();

// Leave shared work (a login check or earlier admitted operations) running.
// Only the caller waiting to start its own operation can be cancelled here.
export async function waitForShared<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
  if (!signal) return start();
  const cancelled = () => new GatewayError('CANCELLED', 'Request cancelled before dispatch.');
  if (signal.aborted) throw cancelled();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => { abort = () => reject(cancelled()); });
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([start(), stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}

export class TemporaryReadFailure extends GatewayError {
  constructor(readonly retryAfter?: string | null) {
    super('BACKEND_UNAVAILABLE', 'Penpot is temporarily unavailable. Try reading again later.');
  }
}

export function temporaryStatus(status: number) {
  return status === 502 || status === 503 || status === 504;
}

function transient(error: unknown) {
  if (error instanceof TemporaryReadFailure) return true;
  if (!(error instanceof Error) || error instanceof GatewayError) return false;
  const code = (error as NodeJS.ErrnoException).code ?? (error.cause as NodeJS.ErrnoException | undefined)?.code;
  return !!code && ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET'].includes(code);
}

function retryDelay(error: unknown, delay: number) {
  const value = error instanceof TemporaryReadFailure && error.retryAfter?.trim();
  if (!value) return delay;
  const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(wait) ? Math.max(wait, delay) : Infinity;
}

/** One deadline per read, including downloads. Spend at most three seconds
 * after the first transient failure, even for sites with long timeouts. */
export async function retryRead<T>(timeoutMs: number,
  read: (signal: AbortSignal, remainingMs: number, attempt: number) => Promise<T>, caller?: AbortSignal): Promise<T> {
  let deadline = performance.now() + timeoutMs;
  const timeout = () => new GatewayError('READ_TIMEOUT', 'The backend read timed out. Try reading again later.');
  const cancelled = () => new GatewayError('CANCELLED', 'Read cancelled.');
  for (let attempt = 0; ; attempt++) {
    if (caller?.aborted) throw cancelled();
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw timeout();
    const timer = AbortSignal.timeout(remaining);
    const signal = caller ? AbortSignal.any([caller, timer]) : timer;
    try {
      const result = await read(signal, remaining, attempt);
      if (caller?.aborted) throw cancelled();
      if (timer.aborted || performance.now() >= deadline) throw timeout();
      return result;
    } catch (error) {
      if (caller?.aborted) throw cancelled();
      if (timer.aborted || performance.now() >= deadline) throw timeout();
      if (attempt >= 2 || !transient(error)) throw error;
      if (!attempt) deadline = Math.min(deadline, performance.now() + 3000);
      const delay = retryDelay(error, 200 * (attempt + 1));
      if (performance.now() + delay >= deadline) throw error;
      try { await sleep(delay, undefined, { signal }); }
      catch { throw caller?.aborted ? cancelled() : timeout(); }
    }
  }
}
