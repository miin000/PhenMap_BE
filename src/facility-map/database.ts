import { Pool } from 'pg';
import { readMilliseconds } from '../configuration/runtime-settings.js';

export const FACILITY_DB = Symbol('FACILITY_DB');

export function createFacilityPool(): Pool {
  const configuredUrl = process.env.DATABASE_URL;
  const url = configuredUrl ? new URL(configuredUrl) : undefined;
  if (url?.searchParams.get('sslmode') === 'require') {
    url.searchParams.set('uselibpqcompat', 'true');
  }
  return new Pool({
    ...(url ? { connectionString: url.toString() } : {}),
    connectionTimeoutMillis: readMilliseconds('FACILITY_DB_CONNECTION_TIMEOUT_MS', 5_000),
    query_timeout: readMilliseconds('FACILITY_DB_QUERY_TIMEOUT_MS', 10_000),
    max: 8,
  });
}
