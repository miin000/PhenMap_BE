import { afterEach, describe, expect, it, vi } from 'vitest';
import { readMilliseconds, readRetryDelays } from './runtime-settings.js';

describe('runtime settings', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('uses defaults and reads integer millisecond overrides', () => {
    expect(readMilliseconds('FACILITY_DB_QUERY_TIMEOUT_MS', 10_000)).toBe(10_000);
    vi.stubEnv('FACILITY_DB_QUERY_TIMEOUT_MS', '7500');
    expect(readMilliseconds('FACILITY_DB_QUERY_TIMEOUT_MS', 10_000)).toBe(7_500);
  });

  it('allows a zero cache TTL but rejects invalid timeout values', () => {
    vi.stubEnv('FACILITY_CACHE_TTL_MS', '0');
    expect(readMilliseconds('FACILITY_CACHE_TTL_MS', 60_000, true)).toBe(0);
    vi.stubEnv('FACILITY_DB_CONNECTION_TIMEOUT_MS', '-1');
    expect(() => readMilliseconds('FACILITY_DB_CONNECTION_TIMEOUT_MS', 5_000)).toThrow(/must be an integer/);
  });

  it('reads retry backoff delays from a comma-separated environment value', () => {
    vi.stubEnv('FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS', '125,350,800');
    expect(readRetryDelays('FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS', [200, 500])).toEqual([125, 350, 800]);
    vi.stubEnv('FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS', '200,nope');
    expect(() => readRetryDelays('FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS', [200, 500])).toThrow(/comma-separated/);
  });
});
