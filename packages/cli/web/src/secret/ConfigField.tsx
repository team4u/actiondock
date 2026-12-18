import { useEffect, useState } from 'react';
import type { BrowserConfigField } from '../../../src/services/browser-secret-input';
import { Badge, Button, Field, Input, Textarea } from '../ui';
import { JsonPreview } from '../ui/CodePreview';
import { SegmentedControl } from '../vendor/helmx/ui/primitives/Tabs';
import { parseDraft } from './values';

const canMask = CSS.supports('-webkit-text-security', 'disc') || CSS.supports('text-security', 'disc');
const sourceLabels = new Map<string, string>([
  ['package', '包级配置'], ['global', '全局配置'], ['env', '环境变量'], ['default', '使用默认值'], ['override', '调用覆盖'],
]);

interface Props {
  field: BrowserConfigField;
  id: string;
  draft: string | undefined;
  initial: string;
  changed: boolean;
  disabled: boolean;
  error?: string;
  legacy: boolean;
  onChange: (draft: string | undefined) => void;
}

export function ConfigField({ field, id, draft, initial, changed, disabled, error, legacy, onChange }: Props) {
  const [revealed, setRevealed] = useState(false);
  const [preview, setPreview] = useState(false);
  useEffect(() => {
    if (disabled) setRevealed(false);
  }, [disabled]);
  const structured = field.type === 'object' || field.type === 'array';
  const multiline = structured || field.multiline === true || initial.includes('\n');
  const masked = field.secret && (!revealed || disabled);
  const value = draft ?? initial;
  const label = legacy ? '新的配置值' : field.description || field.key;
  const hint = legacy ? '敏感配置会加密保存。支持多行，换行按 LF 保存。' : field.description && <code>{field.key}</code>;
  const useBooleanButtons = field.type === 'boolean' && !field.secret;
  const initialStatus = field.source ? sourceLabels.get(field.source) : undefined;
  let previewValue: unknown;
  if (preview && structured && !field.secret) {
    try { previewValue = parseDraft(field.type, value); } catch { /* Show invalid JSON below the editor. */ }
  }
  const fieldProps = {
    id, value, required: false, disabled, autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
  };
  return <div className="ad-tight">
    <Field label={<span className="ad-wrap">{label}</span>} hint={hint} error={error} required={field.required} htmlFor={useBooleanButtons ? false : id}>
      {useBooleanButtons ? <div id={id} tabIndex={-1} aria-invalid={!!error}>
        <SegmentedControl aria-label={label} value={value} onValueChange={onChange} disabled={disabled} items={[
          { value: 'true', label: '启用' }, { value: 'false', label: '关闭' },
        ]} />
      </div> : multiline ? <Textarea {...fieldProps} rows={structured || legacy ? 6 : 3} mono={structured || field.secret}
        className={masked ? (canMask ? 'ad-mask' : 'ad-mask-fallback') : undefined}
        onChange={(event) => onChange(event.target.value)} />
        : <Input {...fieldProps} type={masked ? 'password' : field.type === 'number' ? 'number' : 'text'}
          step={field.type === 'number' ? 'any' : undefined} inputMode={field.type === 'number' ? 'decimal' : undefined}
          mono={field.secret} onChange={(event) => onChange(event.target.value)} />}
    </Field>
    <div className="ad-row">
      {!legacy && initialStatus && <Badge>{initialStatus}</Badge>}
      {!legacy && !initialStatus && <Badge>{field.configured ? '已配置' : '未配置'}</Badge>}
      {!legacy && field.secret && <Badge>敏感</Badge>}
      {field.secret && <Button size="xs" variant="ghost" aria-controls={id} aria-pressed={revealed} disabled={disabled}
        onClick={() => setRevealed(!revealed)}>{revealed ? '遮罩内容' : '显示明文'}</Button>}
      {structured && !field.secret && <Button size="xs" variant="ghost" aria-pressed={preview} disabled={disabled}
        onClick={() => setPreview(!preview)}>{preview ? '隐藏 JSON 预览' : 'JSON 预览'}</Button>}
      {field.type === 'string' && value === '' && draft === undefined && <Button size="xs" variant="ghost" disabled={disabled}
        onClick={() => onChange('')}>写入空字符串</Button>}
      {changed && !field.required && <Button size="xs" variant="ghost" disabled={disabled} onClick={() => onChange(undefined)}>保留原值</Button>}
      {changed && value === '' && field.type === 'string' && <span className="ad-muted ad-small">将写入空字符串</span>}
    </div>
    {preview && structured && !field.secret && (previewValue === undefined
      ? <p className="ad-muted ad-small">填写有效的 JSON 后可预览。</p> : <JsonPreview value={previewValue} />)}
  </div>;
}
