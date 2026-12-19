import type { ConfigValueSchema } from '@actiondock/core/project';
import type { JsonValue } from '@actiondock/sdk';
import type { BrowserConfigField } from '../../../src/services/browser-secret-input';
import { parseDraft, parseJson } from './values';

export type ObjectDraft = ReadonlyMap<string, string | ObjectDraft>;

interface PropertyBase {
  name: string;
  required: boolean;
}

export type ObjectProperty = PropertyBase & (
  | { kind: 'group'; properties: readonly ObjectProperty[] }
  | { kind: 'value'; schema: ConfigValueSchema; masked: boolean }
);

export interface ObjectFormModel {
  properties: readonly ObjectProperty[];
  initial: ObjectDraft | undefined;
}

function includesSecret(schema: ConfigValueSchema): boolean {
  const { properties, items, additionalProperties } = schema;
  return schema.secret === true || Object.values(properties ?? {}).some(includesSecret) ||
    (items !== undefined && includesSecret(items)) ||
    (typeof additionalProperties === 'object' && includesSecret(additionalProperties));
}

function getProperties(schema: ConfigValueSchema): ObjectProperty[] | undefined {
  const { properties: fields } = schema;
  if (schema.secret || schema.enum || !fields || !Object.keys(fields).length) return undefined;
  if (schema.required?.some((name) => !Object.hasOwn(fields, name))) return undefined;
  return Object.entries(fields).map(([name, child]) => {
    const required = schema.required?.includes(name) ?? false;
    const properties = child.type === 'object' ? getProperties(child) : undefined;
    return properties ? { kind: 'group', name, required, properties }
      : { kind: 'value', name, required, schema: child, masked: includesSecret(child) };
  });
}

function hydrate(properties: readonly ObjectProperty[], value: JsonValue): ObjectDraft | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const draft = new Map<string, string | ObjectDraft>();
  for (const [key, entry] of Object.entries(value)) {
    const property = properties.find(({ name }) => name === key);
    if (!property) return undefined;
    if (property.kind === 'value' && property.schema.type === 'string' && typeof entry !== 'string') return undefined;
    const nested = property.kind === 'group' ? hydrate(property.properties, entry)
      : property.schema.type === 'string' && typeof entry === 'string' ? entry : JSON.stringify(entry, null, 2);
    if (nested === undefined) return undefined;
    draft.set(key, nested);
  }
  return draft;
}

export function buildObjectForm(field: BrowserConfigField): ObjectFormModel | undefined {
  if (field.type !== 'object' || !field.schema) return undefined;
  const properties = getProperties(field.schema);
  if (!properties) return undefined;
  const initial = field.value === undefined ? undefined : hydrate(properties, field.value);
  if (field.value !== undefined && initial === undefined) return undefined;
  return { properties, initial };
}

export function sameObjectDraft(left: ObjectDraft, right: ObjectDraft | undefined): boolean {
  if (!right || left.size !== right.size) return false;
  for (const [name, value] of left) {
    const initial = right.get(name);
    if (typeof value === 'string') {
      if (value !== initial) return false;
    } else if (typeof initial === 'string' || !sameObjectDraft(value, initial)) return false;
  }
  return true;
}

export function propertyPath(path: string, name: string): string {
  return `${path}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

export function enumOptions(property: Extract<ObjectProperty, { kind: 'value' }>) {
  const { schema, masked } = property;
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

export function compileObjectDraft(properties: readonly ObjectProperty[], draft: ObjectDraft) {
  const errors = new Map<string, string>();
  function compile(fields: readonly ObjectProperty[], values: ObjectDraft, path: string): JsonValue {
    const entries: [string, JsonValue][] = [];
    for (const field of fields) {
      const nextPath = propertyPath(path, field.name);
      const next = values.get(field.name);
      if (next === undefined) {
        if (field.required) errors.set(nextPath, '请填写此字段。');
      } else if (field.kind === 'group' && typeof next !== 'string') {
        entries.push([field.name, compile(field.properties, next, nextPath)]);
      } else if (field.kind === 'value' && typeof next === 'string') {
        try {
          entries.push([field.name, parseProperty(field.schema, next)]);
        } catch (error) {
          const message = error instanceof Error && !(error instanceof SyntaxError) ? error.message : '输入格式无效。';
          errors.set(nextPath, message);
        }
      }
    }
    return Object.fromEntries(entries);
  }
  return { value: compile(properties, draft, ''), errors };
}
