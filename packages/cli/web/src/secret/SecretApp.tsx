import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JsonValue } from '@actiondock/sdk';
import type { BrowserConfigField } from '../../../src/services/browser-secret-input';
import { takeFragmentTicket } from '../ticket';
import { Button, Callout, LoadingState } from '../ui';
import { Entry, Facts } from '../ui/shared';
import { isImeComposingEvent } from '../vendor/helmx/ui/primitives/primitive-helpers';
import { ConfigField } from './ConfigField';
import { buildConfigForm, compileFormDraft, sameFormDraft, type FormDraft } from './object-values';
import type { BrowsePaths } from './PathPicker';
import { formatInitial, parseDraft } from './values';

type Phase = 'loading' | 'ready' | 'saving' | 'cancelling' | 'saved' | 'cancelled' | 'failed' | 'unknown';
type BrowserContext = { targetLabel: string; fields: readonly BrowserConfigField[]; legacy: boolean };
type FieldError = { message?: string; properties?: ReadonlyMap<string, string> };
type SubmitValues = { value: string } | { entries: [string, JsonValue][] };
let initialTicket = takeFragmentTicket();

function readContext(data: { targetLabel?: unknown; key?: unknown; fields?: unknown } | null): BrowserContext {
  if (typeof data?.targetLabel !== 'string') throw new Error('Invalid context');
  const { targetLabel, key, fields } = data;
  if (typeof key === 'string') {
    return { targetLabel, legacy: true, fields: [{ key, type: 'string', secret: true, required: true, configured: false, multiline: true }] };
  }
  if (!Array.isArray(fields) || !fields.length || fields.some((field) => typeof field?.key !== 'string')) throw new Error('Invalid fields');
  return { targetLabel, legacy: false, fields };
}

function fieldId(index: number) {
  return `config-field-${index}`;
}

const issueMessages = new Map([
  ['required', '请填写此字段。'], ['additionalProperties', '包含未声明的属性。'], ['type', '输入与字段类型不符。'],
  ['enum', '请选择允许的值。'], ['format', '日期或时间格式无效。'], ['minimum', '小于允许的最小值。'],
  ['maximum', '大于允许的最大值。'], ['minLength', '内容太短。'], ['maxLength', '内容太长。'],
  ['timezone', '请选择有效的 IANA 时区。'], ['range', '结束时间不能早于开始时间。'],
]);

function browserIssues(issues: unknown): Map<string, string> {
  const errors = new Map<string, string>();
  if (!Array.isArray(issues)) return errors;
  for (const issue of issues) {
    const message = issueMessages.get(issue?.keyword);
    if (typeof issue?.path === 'string' && message !== undefined && !errors.has(issue.path)) errors.set(issue.path, message);
  }
  return errors;
}

export function SecretApp() {
  const ticket = useRef(initialTicket);
  const locked = useRef(false);
  const [context, setContext] = useState<BrowserContext>();
  const [drafts, setDrafts] = useState(new Map<string, FormDraft>());
  const [errors, setErrors] = useState(new Map<string, FieldError>());
  const [rawFields, setRawFields] = useState(new Set<string>());
  const forms = useMemo(() => new Map(context?.fields.map((field) => [field.key, buildConfigForm(field)])), [context]);
  const [focus, setFocus] = useState<{ index: number }>();
  const [phase, setPhase] = useState<Phase>(ticket.current ? 'loading' : 'failed');
  const [message, setMessage] = useState(ticket.current ? '' : '缺少临时凭据。请在终端重新启动浏览器录入。');
  const fields = context?.fields ?? [];
  const inForm = phase === 'ready' || phase === 'saving' || phase === 'cancelling';
  const rows = fields.map((field) => {
    const initial = formatInitial(field);
    const draft = drafts.get(field.key);
    const objectForm = forms.get(field.key);
    const initialDraft = objectForm && !rawFields.has(field.key) ? objectForm.initial : initial;
    const changed = draft !== undefined && (field.required || field.secret || field.value === undefined || !sameFormDraft(draft, initialDraft));
    return { field, initial, draft, changed, objectForm };
  });
  const updateCount = rows.filter(({ field, changed }) => field.required || changed).length;

  function finish(next: Phase, detail: string) {
    setDrafts(new Map());
    setErrors(new Map());
    setFocus(undefined);
    ticket.current = null;
    setPhase(next);
    setMessage(detail);
  }

  useEffect(() => {
    if (!ticket.current) return;
    initialTicket = null;
    const request = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/context', {
          mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: request.signal,
          headers: { Authorization: `Bearer ${ticket.current}` },
        });
        if (!response.ok) throw new Error('Invalid context');
        setContext(readContext(await response.json()));
        setPhase('ready');
      } catch {
        if (!request.signal.aborted) finish('failed', '无法读取配置项。请查看终端中的录入会话状态。');
      }
    })();
    return () => request.abort();
  }, []);

  useEffect(() => {
    if (!focus || phase !== 'ready') return;
    const input = document.getElementById(fieldId(focus.index));
    const invalid = input?.querySelector<HTMLElement>('[data-config-error], [aria-invalid="true"]') ?? input;
    const control = invalid?.querySelector<HTMLElement>('button[aria-selected="true"], button[role="tab"]') ?? invalid;
    control?.focus();
    control?.scrollIntoView({ block: 'nearest' });
  }, [focus, phase]);

  const browse = useCallback<BrowsePaths>(async (mode, path, signal) => {
    if (!ticket.current) throw new Error('Input session is not active');
    const query = new URLSearchParams({ mode, path });
    const response = await fetch(`/paths?${query}`, { mode: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${ticket.current}` } });
    if (!response.ok) throw new Error('Unable to browse the local directory');
    return response.json();
  }, []);

  function change(key: string, draft: FormDraft | undefined) {
    setDrafts((previous) => {
      const next = new Map(previous);
      if (draft === undefined) next.delete(key);
      else next.set(key, draft);
      return next;
    });
    setErrors((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
    setFocus(undefined);
    setMessage('');
  }

  function toggleRaw(key: string) {
    change(key, undefined);
    setRawFields((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function showErrors(next: Map<string, FieldError>) {
    setErrors(next);
    const index = fields.findIndex(({ key }) => next.has(key));
    if (index >= 0) setFocus({ index });
  }

  function submit() {
    if (phase !== 'ready' || locked.current || !context) return;
    const entries: [string, JsonValue][] = [];
    const failures = new Map<string, FieldError>();
    for (const { field, draft, changed, objectForm } of rows) {
      if (!changed && !field.required) continue;
      if (objectForm && !rawFields.has(field.key)) {
        const compiled = compileFormDraft(objectForm.spec, draft ?? objectForm.initial);
        if (compiled.errors.size) failures.set(field.key, { properties: compiled.errors });
        else if (compiled.value !== undefined) entries.push([field.key, compiled.value]);
      } else if (typeof draft === 'string') {
        try { entries.push([field.key, parseDraft(field.type, draft)]); }
        catch { failures.set(field.key, { message: '输入格式与此配置项的类型不符。' }); }
      } else if (field.value !== undefined) entries.push([field.key, field.value]);
      else failures.set(field.key, { message: '请填写此配置项。' });
    }
    if (failures.size > 0) {
      showErrors(failures);
      return;
    }
    if (context.legacy) {
      const value = entries[0]?.[1];
      if (typeof value === 'string') void send({ value });
    } else void send({ entries });
  }

  async function send(values?: SubmitValues) {
    if (!ticket.current || phase !== 'ready' || locked.current) return;
    locked.current = true;
    const action = values ? 'submit' : 'cancel';
    setPhase(values ? 'saving' : 'cancelling');
    setErrors(new Map());
    setFocus(undefined);
    setMessage('');
    try {
      const response = await fetch(`/${action}`, {
        method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: ticket.current, ...values }),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok === true) {
        if (!values) finish('cancelled', '录入已取消。可以关闭此标签页。');
        else if ('entries' in values && values.entries.length === 0) finish('saved', '没有需要保存的更改。可以关闭此标签页。');
        else finish('saved', '配置已更新。可以关闭此标签页。');
      } else if (values && [400, 413].includes(response.status)) {
        setPhase('ready');
        const key = data?.error?.details?.key;
        if (response.status === 413) setMessage('配置值体积超出上限（请求最大 64 KiB）。请缩减内容后重新提交。');
        else if (typeof key === 'string' && fields.some((field) => field.key === key)) {
          const issues = data.error.details.issues;
          const properties = !rawFields.has(key) && forms.get(key) ? browserIssues(issues) : undefined;
          showErrors(new Map([[key, properties?.size ? { properties } : { message: '配置值不符合要求。请修正后重新提交。' }]]));
        } else setMessage('配置值不符合要求。请修正后重新提交。');
      } else if (data?.error?.code === 'SERVICE_RESULT_UNKNOWN' || data?.code === 'SERVICE_RESULT_UNKNOWN' ||
        response.status === 409 || response.status >= 500 || response.ok) {
        finish('unknown', '无法确认此次操作的结果。请查看终端输出。');
      } else {
        finish('failed', values ? '保存配置失败。请查看终端输出。' : '取消录入失败。请查看终端输出。');
      }
    } catch {
      finish('unknown', '浏览器未收到操作结果。请查看终端输出，确认状态后再操作。');
    } finally { locked.current = false; }
  }

  return <Entry title={!context || context.legacy ? '敏感配置录入' : '配置录入'}>
    {context && <Facts rows={context.legacy ? [['保存范围', context.targetLabel], ['配置项', <code>{fields[0].key}</code>]] : [['保存范围', context.targetLabel]]} />}
    {phase === 'loading' && <LoadingState label="正在读取配置项…" />}
    {inForm && <form className="ad-stack" onSubmit={(event) => { event.preventDefault(); submit(); }} noValidate
      onKeyDown={(event) => {
        if (!event.defaultPrevented && !isImeComposingEvent(event) && event.key === 'Enter' && !event.altKey && !event.shiftKey && event.ctrlKey !== event.metaKey) {
          event.preventDefault();
          submit();
        }
      }}>
      <fieldset className="ad-fieldset ad-stack" disabled={phase !== 'ready'}>
        {rows.map(({ field, initial, draft, changed, objectForm }, index) => <ConfigField key={field.key} field={field} id={fieldId(index)} draft={draft}
          initial={initial} changed={changed} disabled={phase !== 'ready'} legacy={context?.legacy === true}
          error={errors.get(field.key)?.message} propertyErrors={errors.get(field.key)?.properties}
          objectForm={objectForm} browse={browse} raw={rawFields.has(field.key)} onToggleRaw={() => toggleRaw(field.key)}
          onChange={(value) => change(field.key, value)} />)}
        <div className="ad-row">
          {context?.legacy === false && <span className="ad-muted ad-small">将更新 {updateCount} 项配置</span>}
          <span className="ad-spacer" />
          <Button size="sm" pending={phase === 'cancelling'} onClick={() => void send()}>取消录入</Button>
          <Button size="sm" variant="primary" type="submit" pending={phase === 'saving'}>保存配置</Button>
        </div>
      </fieldset>
    </form>}
    {message && <Callout tone={phase === 'unknown' ? 'warn' : ['failed', 'ready'].includes(phase) ? 'err' : 'ok'}>{message}</Callout>}
  </Entry>;
}
