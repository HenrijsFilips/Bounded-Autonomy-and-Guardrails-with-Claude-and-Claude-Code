import { describe, it, expect } from 'vitest';
import { withRetry, withTimeout, ErrorCodes, ReviewError } from '../src/utils/error-handler';
import { RateLimiter } from '../src/utils/rate-limiter';

describe('withRetry', () => {
  it('retries until the function succeeds', async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      if (++calls < 3) throw new Error('flaky');
      return 'ok';
    }, 3, 1);
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('throws RETRY_EXHAUSTED with the last error after all attempts fail', async () => {
    let calls = 0;
    const error = await withRetry(async () => {
      calls++;
      throw new Error('boom');
    }, 2, 1).catch(e => e);
    expect(calls).toBe(2);
    expect(error).toBeInstanceOf(ReviewError);
    expect(error.code).toBe(ErrorCodes.RETRY_EXHAUSTED);
    expect(error.message).toContain('boom');
  });
});

describe('withTimeout', () => {
  it('returns the result when the function finishes in time', async () => {
    await expect(withTimeout(async () => 42, 100)).resolves.toBe(42);
  });

  it('throws AGENT_TIMEOUT with timeoutMs metadata when too slow', async () => {
    const error = await withTimeout(() => new Promise(r => setTimeout(r, 200)), 20, 'too slow').catch(e => e);
    expect(error).toBeInstanceOf(ReviewError);
    expect(error.code).toBe(ErrorCodes.AGENT_TIMEOUT);
    expect(error.message).toBe('too slow');
    expect(error.metadata).toEqual({ timeoutMs: 20 });
  });
});

describe('RateLimiter', () => {
  it('never exceeds maxConcurrent', async () => {
    const limiter = new RateLimiter({ maxConcurrent: 2 });
    let active = 0;
    let maxActive = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      await limiter.acquire(10);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(r => setTimeout(r, 10));
      active--;
      limiter.release();
    }));
    expect(maxActive).toBe(2);
    expect(limiter.getStatus().activeRequests).toBe(0);
  });

  it('reports when the token budget for the window is exhausted', async () => {
    const limiter = new RateLimiter({ maxTokensPerMinute: 1000 });
    expect(limiter.canProceed(800)).toBe(true);
    await limiter.acquire(800);
    limiter.release();
    expect(limiter.canProceed(300)).toBe(false);
    expect(limiter.canProceed(200)).toBe(true);
  });

  it('updates the recorded tokens with the actual usage on release', async () => {
    const limiter = new RateLimiter({ maxRequestsPerMinute: 5 });
    await limiter.acquire(5000);
    limiter.release(1200);
    expect(limiter.getStatus()).toMatchObject({ tokensInWindow: 1200, requestsInWindow: 1, availableRequests: 4 });
  });
});
