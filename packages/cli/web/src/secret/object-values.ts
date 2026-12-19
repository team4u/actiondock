import type { ConfigValueSchema } from '@actiondock/core/project';
import type { JsonValue } from '@actiondock/sdk';
import type { BrowserConfigField } from '../../../src/services/browser-secret-input';
import { parseDraft, parseJson } from './values';

export type ObjectDraft = ReadonlyMap<string, FormDraft>;
export type FormDraft = string | ObjectDraft | CollectionRow[];
export interface CollectionRow { id: number; name: string; value?: FormDraft }

interface PropertyBase {
  name: string;
  required: boolean;
  schema: ConfigValueSchema;
}

export type FormField = PropertyBase & (
  | { kind: 'group'; properties: readonly FormField[] }
  | { kind: 'array' | 'dictionary'; item: FormField }
  | { kind: 'value'; masked: boolean }
);

function includesSecret(schema: ConfigValueSchema): boolean {
  return schema.secret === true || Object.values(schema.properties ?? {}).some(includesSecret) ||
    (schema.items !== undefined && includesSecret(schema.items)) ||
    (typeof schema.additionalProperties === 'object' && includesSecret(schema.additionalProperties));
}

function describe(name: string, schema: ConfigValueSchema, required: boolean): FormField {
  const base = { name, schema, required };
  if (!schema.secret && !schema.enum) {
    const properties = schema.properties;
    if (schema.type === 'object' && properties && Object.keys(properties).length &&
      !schema.required?.some((key) => !Object.hasOwn(properties, key))) {
      return { ...base, kind: 'group', properties: Object.entries(properties).map(([key, child]) =>
        describe(key, child, schema.required?.includes(key) ?? false)) };
    }
    if (schema.type === 'array' && schema.items) return { ...base, kind: 'array', item: describe('', schema.items, true) };
    if (schema.type === 'object' && !properties && typeof schema.additionalProperties === 'object' && !schema.required?.length) {
      return { ...base, kind: 'dictionary', item: describe('', schema.additionalProperties, true) };
    }
  }
  return { ...base, kind: 'value', masked: includesSecret(schema) };
}

function hydrate(field: FormField, value: JsonValue): FormDraft | undefined {
  if (field.kind === 'value') {
    if (field.schema.type === 'string') return typeof value === 'string' ? value : undefined;
    return JSON.stringify(value, null, typeof value === 'object' ? 2 : undefined);
  }
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  if (field.kind === 'group') {
    if (!record) return undefined;
    const draft = new Map<string, FormDraft>();
    for (const [key, entry] of Object.entries(record)) {
      const child = field.properties.find((property) => property.name === key);
      const childDraft = child && hydrate(child, entry);
      if (childDraft === undefined) return undefined;
      draft.set(key, childDraft);
    }
    return draft;
  }
  const entries = field.kind === 'array' ? Array.isArray(value) && value.map((entry) => ['', entry] as const)
    : record && Object.entries(record);
  if (!entries || entries.length > 128) return undefined;
  const rows: CollectionRow[] = [];
  for (const [name, entry] of entries) {
    const row = hydrate(field.item, entry);
    if (row === undefined) return undefined;
    rows.push({ id: rows.length, name, value: row });
  }
  return rows;
}

export function buildConfigForm(field: BrowserConfigField) {
  if (!field.schema) return undefined;
  const schema = { ...field.schema, type: field.schema.type ?? field.type };
  const spec = describe(field.key, schema, field.required);
  if (spec.kind === 'value' && (field.secret || !schema.format && !schema['x-actiondock'])) return undefined;
  const initial = field.value === undefined ? undefined : hydrate(spec, field.value);
  if (field.value !== undefined && initial === undefined) return undefined;
  return { spec, initial };
}

export function emptyDraftFor(field: FormField): FormDraft | undefined {
  if (field.kind === 'group') return new Map();
  if (field.kind !== 'value') return [];
  return undefined;
}

export function sameFormDraft(left: FormDraft | undefined, right: FormDraft | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || typeof left === 'string' || typeof right === 'string') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((row, index) =>
      row.name === right[index].name && sameFormDraft(row.value, right[index].value));
  }
  return left.size === right.size && [...left].every(([name, value]) => sameFormDraft(value, right.get(name)));
}

export function propertyPath(path: string, name: string | number): string {
  return `${path}/${String(name).replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

export function enumOptions(schema: ConfigValueSchema, masked = false) {
  if (masked || !schema.enum?.length || !schema.enum.every((value) =>
    ['string', 'number', 'boolean'].includes(typeof value))) return undefined;
  return schema.enum.map((value, index) => ({
    value: String(index),
    draft: schema.type === 'string' && typeof value === 'string' ? value : JSON.stringify(value),
    label: value === '' ? '空字符串' : String(value),
  }));
}

function parseProperty(schema: ConfigValueSchema, draft: string): JsonValue {
  const type = schema.type;
  const value = type === 'integer' ? parseDraft('number', draft) : type ? parseDraft(type, draft) : parseJson(draft);
  if (type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) throw new Error('请输入整数。');
  if (typeof value === 'number' && ((schema.minimum !== undefined && value < schema.minimum) ||
    (schema.maximum !== undefined && value > schema.maximum))) throw new Error([
      schema.minimum !== undefined && `最小值为 ${schema.minimum}`,
      schema.maximum !== undefined && `最大值为 ${schema.maximum}`,
    ].filter(Boolean).join('，') + '。');
  if (typeof value === 'string') {
    const length = [...value].length;
    if ((schema.minLength !== undefined && length < schema.minLength) ||
      (schema.maxLength !== undefined && length > schema.maxLength)) throw new Error([
        schema.minLength !== undefined && `至少填写 ${schema.minLength} 个字符`,
        schema.maxLength !== undefined && `最多填写 ${schema.maxLength} 个字符`,
      ].filter(Boolean).join('，') + '。');
  }
  return value;
}

const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

export function compileFormDraft(spec: FormField, draft: FormDraft | undefined) {
  const errors = new Map<string, string>();
  function compile(field: FormField, value: FormDraft | undefined, path: string): JsonValue | undefined {
    if (value === undefined) {
      if (field.kind === 'group' && field.required) value = new Map();
      else {
        if (field.required) errors.set(path, '请填写此字段。');
        return undefined;
      }
    }
    if (field.kind === 'group' && typeof value !== 'string' && !Array.isArray(value)) {
      const entries: [string, JsonValue][] = [];
      for (const child of field.properties) {
        const next = compile(child, value.get(child.name), propertyPath(path, child.name));
        if (next !== undefined) entries.push([child.name, next]);
      }
      return Object.fromEntries(entries);
    }
    if ((field.kind === 'array' || field.kind === 'dictionary') && Array.isArray(value)) {
      const entries: [string, JsonValue][] = [];
      const seen = new Set<string>();
      for (const [index, row] of value.entries()) {
        const rowPath = propertyPath(path, index);
        if (field.kind === 'dictionary' && (forbiddenKeys.has(row.name) || seen.has(row.name))) {
          errors.set(rowPath, '键名不可重复或使用保留名称。');
          continue;
        }
        seen.add(row.name);
        const next = compile(field.item, row.value, rowPath);
        if (next !== undefined) entries.push([row.name, next]);
      }
      return field.kind === 'array' ? entries.map(([, entry]) => entry) : Object.fromEntries(entries);
    }
    if (field.kind === 'value' && typeof value === 'string') {
      try { return parseProperty(field.schema, value); }
      catch (error) {
        const message = error instanceof Error && !(error instanceof SyntaxError) ? error.message : '输入格式无效。';
        errors.set(path, message);
        return undefined;
      }
    }
    errors.set(path, '输入格式无效。');
    return undefined;
  }
  return { value: compile(spec, draft, ''), errors };
}
