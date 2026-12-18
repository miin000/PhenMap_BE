export function readMilliseconds(name: string, fallback: number, allowZero = false): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`${name} must be an integer ${allowZero ? 'greater than or equal to 0' : 'greater than 0'}.`);
  }
  return value;
}

export function readRetryDelays(name: string, fallback: number[]): number[] {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.some((part) => !/^\d+$/u.test(part))) {
    throw new Error(`${name} must be a comma-separated list of non-negative integers.`);
  }
  return parts.map(Number);
}
