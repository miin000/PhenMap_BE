import { describe, expect, it } from 'vitest';
import { classifyDatabaseFailure } from './database-errors.js';

describe('classifyDatabaseFailure', () => {
  it('distinguishes PostgreSQL authentication failures', () => {
    expect(classifyDatabaseFailure({ code: '28P01' })).toMatchObject({
      code: '28P01', category: 'authentication',
    });
  });

  it('distinguishes network errors and connection timeouts', () => {
    expect(classifyDatabaseFailure({ code: 'ECONNRESET' }).category).toBe('network');
    expect(classifyDatabaseFailure({ code: 'EACCES' }).category).toBe('network');
    expect(classifyDatabaseFailure({ code: 'ETIMEDOUT' }).category).toBe('cold_start');
  });
});
