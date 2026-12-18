import type { JsonValue } from '@actiondock/sdk';
import type { BrowserConfigField } from '../../../src/services/browser-secret-input';

export function formatInitial(field: BrowserConfigField): string {
  if (field.value === undefined || field.secret) return '';
  if (typeof field.value === 'string') return field.value.replace(/\r\n?/g, '\n');
  return JSON.stringify(field.value, null, 2);
}

export function parseDraft(type: BrowserConfigField['type'], draft: string): JsonValue {
  if (type === 'string') return draft;
  // JSON.stringify would silently replace non-finite numbers with null.
  const value: JsonValue = JSON.parse(draft, (_key, item: unknown) => {
    if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('Non-finite number');
    return item;
  });
  const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (type !== actual) throw new Error('Invalid configuration value type');
  return value;
}
