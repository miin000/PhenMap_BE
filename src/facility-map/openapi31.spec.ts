import { describe, expect, it } from 'vitest';
import { normalizeOpenApi31 } from './openapi31.js';

describe('normalizeOpenApi31', () => {
  it('converts nullable schemas to JSON Schema type unions', () => {
    expect(normalizeOpenApi31({ type: 'string', nullable: true })).toEqual({ type: ['string', 'null'] });
    expect(normalizeOpenApi31({ $ref: '#/components/schemas/Feature', nullable: true })).toEqual({
      anyOf: [{ $ref: '#/components/schemas/Feature' }, { type: 'null' }],
    });
  });
});
