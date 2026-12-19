import { useId, useState } from 'react';
import { Button, Field, Input, SegmentedControl, Select, Textarea } from '../ui';
import { maskedTextareaClass } from './masked-textarea';
import { enumOptions, type FormField } from './object-values';
import { PathPicker, type BrowsePaths } from './PathPicker';

interface InputProps {
  id: string;
  'aria-label'?: string;
  value: string;
  disabled: boolean;
  onChange: (value: string | undefined) => void;
}

const unitMs = { ms: 1, s: 1000, min: 60_000, h: 3_600_000 } as const;

function DurationField({ baseUnit, value, onChange, ...input }: InputProps & { baseUnit: keyof typeof unitMs }) {
  const unitId = useId();
  const [unit, setUnit] = useState(baseUnit);
  const scale = unitMs[unit] / unitMs[baseUnit];
  return <div className="ad-field-pair">
    <Input {...input} type="number" step="any" value={value === '' || scale === 1 ? value : String(Number(value) / scale)}
      onChange={(event) => {
        const next = event.target.value;
        onChange(next === '' ? undefined : scale === 1 ? next : String(Number(next) * scale));
      }} />
    <Select id={unitId} aria-label="时间单位" disabled={input.disabled} value={unit}
      options={Object.keys(unitMs).map((value) => ({ value, label: value }))}
      onChange={(event) => { if (Object.hasOwn(unitMs, event.target.value)) setUnit(event.target.value as keyof typeof unitMs); }} />
  </div>;
}

function OffsetField({ format, value, onChange, ...input }: InputProps & { format: 'date-time' | 'time' }) {
  const offsetId = useId();
  const [initialOffset, setInitialOffset] = useState('Z');
  const pattern = format === 'time' ? /^(\d{2}:\d{2}(?::[0-5]\d(?:\.\d+)?)?)(.*)$/
    : /^(\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::[0-5]\d(?:\.\d+)?)?)(.*)$/;
  const match = pattern.exec(value);
  const local = match?.[1].replace('t', 'T') ?? '';
  const offset = match?.[2] ?? initialOffset;
  if (value && (!match || offset.startsWith(':') || /\.\d{4}/.test(local))) {
    return <Input {...input} value={value} mono onChange={(event) => onChange(event.target.value || undefined)} />;
  }
  return <div className="ad-field-pair">
    <Input {...input} type={format === 'time' ? 'time' : 'datetime-local'} value={local} step="any"
      onChange={(event) => {
        const next = event.target.value;
        const seconds = /(?:T|^)\d{2}:\d{2}$/.test(next) ? ':00' : '';
        if (!next) setInitialOffset(offset);
        onChange(next ? `${next}${seconds}${offset}` : undefined);
      }} />
    <Input id={offsetId} disabled={input.disabled} aria-label={`${input['aria-label']} · 时区偏移`}
      placeholder="Z / +08:00" mono value={offset} onChange={(event) => {
        const next = event.target.value.trim();
        if (!local) setInitialOffset(next);
        else onChange(`${local}${next}`);
      }} />
  </div>;
}

const timeZones = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? []).filter((value) => value !== 'UTC')];

function TimezoneField({ id, value, onChange, disabled, 'aria-label': label }: InputProps) {
  const searchId = useId();
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const zones = timeZones.filter((zone) => zone !== value && zone.toLowerCase().includes(query));
  if (value) zones.unshift(value);
  return <div className="ad-tight">
    <Input id={searchId} required={false} disabled={disabled} value={search} aria-label={`搜索 ${label}`} placeholder="搜索时区"
      onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
      }} />
    <Select id={id} disabled={disabled} value={value} placeholder="选择时区" options={zones.map((value) => ({ value, label: value }))}
      onChange={(event) => { onChange(event.target.value); setSearch(''); }} />
  </div>;
}

export function ScalarField({ field, value, disabled, error, browse, onChange, clearable }: {
  field: Extract<FormField, { kind: 'value' }>;
  value?: string;
  disabled: boolean;
  error?: string;
  browse: BrowsePaths;
  onChange: InputProps['onChange'];
  clearable: boolean;
}) {
  const id = useId();
  const { name, required, schema, masked } = field;
  const label = schema.title || name;
  const { type, format, 'x-actiondock': presentation } = schema;
  const options = enumOptions(schema, masked);
  const segmented = !options && type === 'boolean' && !masked;
  const json = type === 'object' || type === 'array' || type === undefined;
  const input = { id, 'aria-label': label, disabled, value: value ?? '', onChange };
  const props = { id, disabled, 'aria-label': label, value: input.value, autoComplete: 'off', autoCapitalize: 'off', spellCheck: false };
  const widget = masked ? undefined : presentation?.widget;
  let control;
  if (options) {
    control = <Select id={id} disabled={disabled} value={options.find((option) => option.draft === value)?.value ?? ''}
      placeholder="请选择" options={options} onChange={(event) => onChange(options.find((option) => option.value === event.target.value)?.draft)} />;
  } else if (widget === 'timezone') {
    control = <TimezoneField {...input} />;
  } else if (widget === 'duration') {
    control = <DurationField {...input} baseUnit={presentation?.unit ?? 'ms'} />;
  } else if (!masked && (format === 'time' || format === 'date-time')) {
    control = <OffsetField {...input} format={format} />;
  } else if (segmented) {
    control = <div id={id} tabIndex={-1} aria-invalid={!!error}><SegmentedControl aria-label={label} value={input.value}
      disabled={disabled} onValueChange={onChange} items={[{ value: 'true', label: '启用' }, { value: 'false', label: '关闭' }]} /></div>;
  } else if (json || value?.includes('\n')) {
    control = <Textarea {...props} rows={3} mono={json || masked}
      className={masked ? maskedTextareaClass : undefined} onChange={(event) => onChange(event.target.value)} />;
  } else {
    const typeOfInput = masked ? 'password' : format === 'date' ? 'date' : 'text';
    const pathMode = widget === 'file' ? 'file' : widget === 'directory' || widget === 'workspace' ? 'directory' : undefined;
    control = <Input {...props} type={typeOfInput} mono={masked}
      inputMode={type === 'number' ? 'decimal' : type === 'integer' ? 'numeric' : undefined}
      onChange={(event) => onChange(event.target.value || (typeOfInput === 'date' ? undefined : ''))}
      suffix={pathMode && <PathPicker label={label} mode={pathMode} disabled={disabled} value={input.value} browse={browse} onSelect={onChange} />} />;
  }
  return <div className="ad-tight">
    <Field label={<span className="ad-wrap">{label}</span>} hint={schema.description} htmlFor={segmented ? false : id} required={required} error={error}>
      {control}
    </Field>
    {clearable && value !== undefined && <div><Button size="xs" variant="ghost" disabled={disabled}
      onClick={() => onChange(undefined)} aria-label={`省略 ${label}`}>省略此字段</Button></div>}
    {!options && !format && !widget && type === 'string' && value === undefined && <div><Button size="xs" variant="ghost" disabled={disabled}
      onClick={() => onChange('')} aria-label={`将 ${label} 留空`}>写入空字符串</Button></div>}
  </div>;
}
