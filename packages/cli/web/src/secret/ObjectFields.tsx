import { useId, useState, type ReactNode } from 'react';
import { Button, ErrorText, Field, Input, ScreenSection, SegmentedControl, Select, Textarea } from '../ui';
import { enumOptions, propertyPath, type ObjectDraft, type ObjectProperty } from './object-values';
import { maskedTextareaClass } from './masked-textarea';

const emptyDraft: ObjectDraft = new Map();

interface GroupProps {
  label: ReactNode;
  properties: readonly ObjectProperty[];
  draft?: ObjectDraft;
  errors?: ReadonlyMap<string, string>;
  error?: string;
  path: string;
  required: boolean;
  disabled: boolean;
  onChange: (draft: ObjectDraft | undefined) => void;
}

// Uses the same ScreenSection and Field composition as Helmx SchemaForm.
export function ObjectFields({ label, properties, draft, errors, error, path, required, disabled, onChange }: GroupProps) {
  const [open, setOpen] = useState(true);
  const invalid = error !== undefined || !!errors && [...errors.keys()].some((key) => key.startsWith(`${path}/`));
  const values = draft ?? emptyDraft;
  const change = (name: string, value: string | ObjectDraft | undefined) => {
    const next = new Map(values);
    if (value === undefined) next.delete(name);
    else next.set(name, value);
    onChange(next);
  };
  return <ScreenSection title={label} collapsible rule open={open || invalid} onOpenChange={setOpen}
    titleExtra={draft === undefined
      ? <Button size="xs" variant="ghost" disabled={disabled} onClick={() => { onChange(emptyDraft); setOpen(true); }}>添加对象</Button>
      : path !== '' && !required && <Button size="xs" variant="ghost" disabled={disabled} onClick={() => onChange(undefined)}>移除对象</Button>}>
    {error && <ErrorText tabIndex={-1} data-config-error>{error}</ErrorText>}
    {(draft !== undefined || required || path === '') && <div className="ad-object-fields ad-tight">
      {properties.map((property) => {
        const fieldPath = propertyPath(path, property.name);
        const value = values.get(property.name);
        if (property.kind === 'group') {
          return <ObjectFields key={property.name} label={property.name} properties={property.properties} path={fieldPath}
            draft={typeof value === 'string' ? undefined : value} errors={errors} error={errors?.get(fieldPath)}
            disabled={disabled} required={property.required} onChange={(next) => change(property.name, next)} />;
        }
        return <ObjectValueField key={property.name} property={property} value={typeof value === 'string' ? value : undefined}
          error={errors?.get(fieldPath)} disabled={disabled} onChange={(next) => change(property.name, next)} />;
      })}
    </div>}
  </ScreenSection>;
}

function ObjectValueField({ property, value, disabled, error, onChange }: {
  property: Extract<ObjectProperty, { kind: 'value' }>;
  value?: string;
  disabled: boolean;
  error?: string;
  onChange: (value: string | undefined) => void;
}) {
  const id = useId();
  const { name, required, schema, masked } = property;
  const type = schema.type;
  const options = enumOptions(property);
  const segmented = !options && type === 'boolean' && !masked;
  const json = type === 'object' || type === 'array' || type === undefined;
  const multiline = json || value?.includes('\n');
  const props = {
    id, disabled, value: value ?? '', autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
  };
  return <div className="ad-tight">
    <Field label={<span className="ad-wrap">{name}</span>} htmlFor={segmented ? false : id} required={required} error={error}>
      {options ? <Select id={id} disabled={disabled} value={options.find((option) => option.draft === value)?.value ?? ''}
          placeholder="请选择" options={options} onChange={(event) => onChange(options.find((option) => option.value === event.target.value)?.draft)} />
        : segmented ? <div id={id} tabIndex={-1} aria-invalid={!!error}>
          <SegmentedControl aria-label={name} value={props.value} onValueChange={onChange} disabled={disabled} items={[
            { value: 'true', label: '启用' }, { value: 'false', label: '关闭' },
          ]} />
        </div> : multiline ? <Textarea {...props} rows={3} mono={json || masked} aria-label={name}
          className={masked ? maskedTextareaClass : undefined} onChange={(event) => onChange(event.target.value)} />
          : <Input {...props} type={masked ? 'password' : 'text'} mono={masked}
            inputMode={type === 'number' ? 'decimal' : type === 'integer' ? 'numeric' : undefined}
            onChange={(event) => onChange(event.target.value)} />}
    </Field>
    {!required && value !== undefined && <div><Button size="xs" variant="ghost" disabled={disabled}
      onClick={() => onChange(undefined)} aria-label={`省略 ${name}`}>省略此字段</Button></div>}
    {!options && type === 'string' && value === undefined && <div><Button size="xs" variant="ghost" disabled={disabled}
      onClick={() => onChange('')} aria-label={`将 ${name} 留空`}>写入空字符串</Button></div>}
  </div>;
}
