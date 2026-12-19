import { useId, useState } from 'react';
import { Button, ErrorText, Field, Input, MultiSelect, ScreenSection } from '../ui';
import { emptyDraftFor, enumOptions, propertyPath, type CollectionRow, type FormDraft, type FormField } from './object-values';
import type { BrowsePaths } from './PathPicker';
import { ScalarField } from './ScalarField';

interface Props {
  field: FormField;
  draft?: FormDraft;
  errors?: ReadonlyMap<string, string>;
  path: string;
  disabled: boolean;
  browse: BrowsePaths;
  onChange: (draft: FormDraft | undefined) => void;
}

export function ObjectFields({ field, draft, errors, path, disabled, browse, onChange }: Props) {
  const [open, setOpen] = useState(true);
  const { name, schema, required } = field;
  const label = schema.title || name;
  const error = errors?.get(path);
  const invalid = error !== undefined || !!errors && [...errors.keys()].some((key) => key.startsWith(`${path}/`));
  const row = path !== '' && field.name === '';
  const shared = { errors, disabled, browse };
  if (field.kind === 'value') return <ScalarField field={{ ...field, name: label || '值' }}
    value={typeof draft === 'string' ? draft : undefined} disabled={disabled} error={error} browse={browse} onChange={onChange}
    clearable={!required && path !== ''} />;

  const collection = field.kind !== 'group';
  const canShow = collection || draft !== undefined || required || path === '';
  const actions = draft === undefined && (!canShow || collection)
    ? <Button size="xs" variant="ghost" disabled={disabled} onClick={() => { onChange(emptyDraftFor(field)); setOpen(true); }}>
      {field.kind === 'array' ? '写入空列表' : field.kind === 'dictionary' ? '写入空对象' : '添加对象'}</Button>
    : path !== '' && !required && <Button size="xs" variant="ghost" disabled={disabled} onClick={() => onChange(undefined)}>省略此字段</Button>;
  return <ScreenSection title={label || (row ? '值' : name)} collapsible rule open={open || invalid} onOpenChange={setOpen} titleExtra={actions}>
    {schema.description && <span className="ad-muted ad-small">{schema.description}</span>}
    {error && <ErrorText tabIndex={-1} data-config-error>{error}</ErrorText>}
    {canShow && (field.kind === 'group'
      ? <ObjectGroup {...shared} field={field} path={path} draft={draft} onChange={onChange} />
      : <CollectionFields {...shared} field={field} path={path} draft={Array.isArray(draft) ? draft : []} onChange={onChange} />)}
  </ScreenSection>;
}

function ObjectGroup({ field, draft, path, onChange, ...shared }: Omit<Props, 'field'> & { field: Extract<FormField, { kind: 'group' }> }) {
  const values = typeof draft !== 'string' && !Array.isArray(draft) ? draft : undefined;
  const range = field.schema['x-actiondock']?.widget?.endsWith('-range');
  const render = (property: FormField) => <ObjectFields key={property.name} {...shared} field={property}
    path={propertyPath(path, property.name)} draft={values?.get(property.name)} onChange={(value) => {
      const next = new Map(values);
      if (value === undefined) next.delete(property.name);
      else next.set(property.name, value);
      onChange(next);
    }} />;
  const endpoints = range ? ['start', 'end'].flatMap((key) => field.properties.filter(({ name }) => name === key)) : [];
  return <div className="ad-object-fields ad-tight">
    {range && <div className="ad-field-pair">{endpoints.map(render)}</div>}
    {field.properties.filter((property) => !endpoints.includes(property)).map(render)}
  </div>;
}

function CollectionFields({ field, draft, path, errors, disabled, browse, onChange }: Omit<Props, 'field' | 'draft'> & {
  field: Extract<FormField, { kind: 'array' | 'dictionary' }>;
  draft: CollectionRow[];
}) {
  const id = useId();
  const dictionary = field.kind === 'dictionary';
  const options = !dictionary && field.item.kind === 'value' ? enumOptions(field.item.schema, field.item.masked) : undefined;
  const selected = options?.map((option) => ({ ...option, row: draft.find((row) => row.value === option.draft) }));
  if (selected && draft.every((row) => selected.some((option) => option.row === row))) {
    return <Field htmlFor={id} label="可选值" error={draft.map((_, index) => errors?.get(propertyPath(path, index))).find(Boolean)}>
      <MultiSelect id={id} disabled={disabled} searchable options={selected} value={selected.filter((option) => option.row).map((option) => option.value)}
        onValuesChange={(values) => onChange(values.flatMap((value, id) => {
          const option = selected.find((entry) => entry.value === value);
          return option ? [{ id, name: '', value: option.draft }] : [];
        }))} />
    </Field>;
  }
  return <div className="ad-object-fields ad-tight">
    {draft.map((entry, index) => {
      const rowPath = propertyPath(path, index);
      const update = (next: CollectionRow) => onChange(draft.map((row) => row.id === entry.id ? next : row));
      const move = (to: number) => {
        const next = [...draft];
        next[index] = draft[to];
        next[to] = entry;
        onChange(next);
      };
      return <div key={entry.id} className="ad-collection-row ad-tight">
        <div className="ad-row">
          {!dictionary && draft.length > 1 && <>
            <Button size="xs" variant="ghost" disabled={disabled || index === 0} onClick={() => move(index - 1)}>上移</Button>
            <Button size="xs" variant="ghost" disabled={disabled || index === draft.length - 1} onClick={() => move(index + 1)}>下移</Button>
          </>}
          <Button size="xs" variant="ghost" disabled={disabled} onClick={() => onChange(draft.filter((row) => row.id !== entry.id))}>移除</Button>
        </div>
        {dictionary && <Field htmlFor={`${id}-${entry.id}`} label="键名" error={errors?.get(rowPath)}>
          <Input id={`${id}-${entry.id}`} value={entry.name} disabled={disabled}
            onChange={(event) => update({ ...entry, name: event.target.value })} />
        </Field>}
        <ObjectFields field={field.item} draft={entry.value} errors={errors} path={rowPath} disabled={disabled} browse={browse}
          onChange={(value) => update({ ...entry, value })} />
      </div>;
    })}
    <div><Button size="xs" disabled={disabled || draft.length >= 128} onClick={() => {
      const id = draft.reduce((next, row) => Math.max(next, row.id + 1), 0);
      onChange([...draft, { id, name: '', value: emptyDraftFor(field.item) }]);
    }}>{dictionary ? '添加键值' : '添加一项'}</Button></div>
  </div>;
}
