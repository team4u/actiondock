import type { ReactNode } from 'react';
import { Button, Card, IconButton, Select } from './index';
import { useTheme } from './theme';

export function ThemeButton() {
  const { dark, toggle } = useTheme();
  return <IconButton size="sm" icon={dark ? 'sun' : 'moon'} label={dark ? '浅色主题' : '深色主题'} onClick={toggle} />;
}

export function Entry({ title, children }: { title: string; children: ReactNode }) {
  return <div className="ad-entry">
    <header><span className="ad-brand">ActionDock</span><ThemeButton /></header>
    <main><Card><div className="ad-stack"><h1>{title}</h1>{children}</div></Card></main>
  </div>;
}

export function SelectValue({ value, options, onChange, label, disabled, size }: {
  value: string; options: ReadonlyArray<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void; label?: string; disabled?: boolean; size?: 'sm' | 'md';
}) {
  // Radix reserves the empty string for clearing selection.
  return <Select size={size} aria-label={label} disabled={disabled} value={`:${value}`}
    options={options.map((option) => ({ ...option, value: `:${option.value}` }))}
    onChange={(event) => onChange(event.target.value.slice(1))} />;
}

export function FormActions({ busy, submitLabel = '保存', submit, cancel, danger }: {
  busy: boolean; submitLabel?: string; submit?: () => void; cancel: () => void; danger?: ReactNode;
}) {
  return <div className="ad-row ad-form-actions">
    {danger}<span className="ad-spacer" />
    <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>取消</Button>
    {submit && <Button size="sm" variant="primary" pending={busy} onClick={submit}>{submitLabel}</Button>}
  </div>;
}

export function Facts({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode]> }) {
  return <dl className="ad-kv">{rows.map(([label, value]) => <Fact key={label} label={label} value={value} />)}</dl>;
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return <><dt>{label}</dt><dd>{value}</dd></>;
}
