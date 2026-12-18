export function normalizeOpenApi31<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => normalizeOpenApi31(item)) as T;
  if (!value || typeof value !== 'object') return value;

  const source = value as Record<string, unknown>;
  const converted: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(source)) {
    if (key !== 'nullable') converted[key] = normalizeOpenApi31(child);
  }
  if (source.nullable === true) {
    if (typeof converted.type === 'string') converted.type = [converted.type, 'null'];
    else {
      const base = { ...converted };
      converted.anyOf = [base, { type: 'null' }];
      for (const key of Object.keys(base)) delete converted[key];
      converted.anyOf = [base, { type: 'null' }];
    }
  }
  return converted as T;
}
