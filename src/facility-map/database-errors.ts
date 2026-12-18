export type DatabaseFailure = {
  code: string;
  category: 'authentication' | 'network' | 'cold_start' | 'unknown';
  message: string;
};

const AUTH_CODES = new Set(['28P01', '28000']);
const COLD_START_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT']);
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ECONNABORTED',
  'EACCES',
  'EPERM',
]);

export function classifyDatabaseFailure(error: unknown): DatabaseFailure {
  const candidate = error && typeof error === 'object'
    ? error as { code?: unknown; name?: unknown }
    : {};
  const code = typeof candidate.code === 'string'
    ? candidate.code
    : typeof candidate.name === 'string'
      ? candidate.name
      : 'UNKNOWN';

  if (AUTH_CODES.has(code)) {
    return { code, category: 'authentication', message: 'Database authentication failed.' };
  }
  if (COLD_START_CODES.has(code)) {
    return { code, category: 'cold_start', message: 'Database is not ready after a connection timeout.' };
  }
  if (NETWORK_CODES.has(code)) {
    return { code, category: 'network', message: 'Database network connection failed.' };
  }
  return { code, category: 'unknown', message: 'Database request failed.' };
}
