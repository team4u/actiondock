import { useRef, useState } from 'react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Field, Input, ModalDialog, MonoId, Textarea } from '../ui';
import { Facts, FormActions, SelectValue } from '../ui/shared';
import { useApi, type Token, type View } from './api';
import { formatDate, localDateTime, tokenState, tokenStates } from './format';
import { useMutation } from './use-resource';

interface Props { type: 'create' | 'edit' | 'batch'; token?: Token; views: View[]; ids: string[]; close: () => void; changed: (message: string) => void }

export function TokenEditor({ type, token, views, ids, close, changed }: Props) {
  const api = useApi();
  const mutation = useMutation();
  const [names, setNames] = useState(token?.name ?? '');
  const [viewId, setViewId] = useState(token?.viewId ?? (type === 'create' ? views.find((view) => view.enabled !== false)?.id ?? views[0]?.id ?? '' : ''));
  const [expiry, setExpiry] = useState(localDateTime(token?.expiresAt));
  const [enabled, setEnabled] = useState(token?.enabled ?? true);
  const [batchState, setBatchState] = useState('');
  const [confirmation, setConfirmation] = useState<'reset' | 'delete'>();
  const form = useRef<HTMLFormElement>(null);
  const path = token ? `/tokens/${encodeURIComponent(token.id)}` : '/tokens';
  const selectedView = views.find(({ id }) => id === viewId);
  const status = token && tokenState(token, views.find(({ id }) => id === token.viewId));
  const roleOptions = [
    { value: '', label: type === 'batch' ? '保留现有角色' : '选择角色' },
    ...views.map((view) => ({ value: view.id, label: `${view.name}${view.enabled === false ? '（已停用）' : ''}` })),
  ];
  const title = token?.name ?? (type === 'batch' ? '批量调整令牌' : '创建访问令牌');

  function save() {
    if (type === 'batch') {
      if (!ids.length || (!viewId && !batchState)) { mutation.setError('请选择要修改的角色或状态。'); return; }
      void mutation.execute(async () => {
        await api.put(path, { ids, viewId: viewId || undefined, enabled: batchState ? batchState === 'enabled' : undefined });
        changed(`已调整 ${ids.length} 枚令牌。`);
      });
      return;
    }
    const namesList = type === 'edit' ? [names.trim()] : names.split('\n').map((name) => name.trim()).filter(Boolean);
    if (!namesList[0] || !viewId) { mutation.setError('请输入令牌名称并选择角色。'); return; }
    if (new Set(namesList).size !== namesList.length) { mutation.setError('令牌名称重复。请为每行填写不同的名称。'); return; }
    void mutation.execute(async () => {
      const expiresAt = expiry ? new Date(expiry).toISOString() : null;
      if (type === 'create') {
        await api.post(path, { names: namesList, viewId, expiresAt });
        changed(`已创建 ${namesList.length} 枚令牌。通过「连接与复制」获取凭据。`);
      } else {
        await api.put(path, { name: namesList[0], viewId, enabled, expiresAt: expiry === localDateTime(token?.expiresAt) ? undefined : expiresAt });
        changed('令牌已更新。');
      }
    });
  }

  return <ModalDialog open fullscreenOnMobile title={title} meta={token && <MonoId value={token.id} />} titleExtra={status && <Badge>{tokenStates[status]}</Badge>}
    initialFocus="first-field" closeDisabled={mutation.busy} onClose={close} onSubmit={() => form.current?.requestSubmit()}
    footer={<FormActions busy={mutation.busy} cancel={close} submit={() => form.current?.requestSubmit()} submitLabel={type === 'create' ? '创建令牌' : '保存调整'}
      danger={token && <Button size="sm" variant="danger" disabled={mutation.busy} onClick={() => setConfirmation('delete')}>删除令牌</Button>} />}>
    <form className="ad-stack" ref={form} onSubmit={(event) => { event.preventDefault(); save(); }}>
      <fieldset className="ad-fieldset ad-stack" disabled={mutation.busy}>
        {type === 'create' && <Field label="令牌名称" required hint="每行填写一个使用者名称，如张三或值班机器人。">
          <Textarea rows={5} value={names} onChange={(event) => setNames(event.target.value)} />
        </Field>}
        {type === 'edit' && <Field label="令牌名称" required><Input value={names} onChange={(event) => setNames(event.target.value)} /></Field>}
        {type === 'batch' && <div className="ad-muted">将批量调整 {ids.length} 枚令牌。</div>}
        <Field label="角色视图" required={type !== 'batch'}><SelectValue value={viewId} onChange={setViewId} options={roleOptions} disabled={mutation.busy} /></Field>
        {selectedView?.enabled === false && <Callout tone="warn">该角色已停用，关联令牌将无法通过认证。</Callout>}
        {type !== 'batch' && <Field label="到期时间" hint="使用浏览器本地时区。留空时长期有效。">
          <Input value={expiry} onChange={(event) => setExpiry(event.target.value)} type="datetime-local" />
        </Field>}
        {type === 'edit' && <Checkbox label="启用令牌" checked={enabled} onChange={setEnabled} />}
        {type === 'batch' && <Field label="令牌状态"><SelectValue value={batchState} onChange={setBatchState} disabled={mutation.busy} options={[
          { value: '', label: '保留现有状态' }, { value: 'enabled', label: '启用' }, { value: 'disabled', label: '停用' },
        ]} /></Field>}
      </fieldset>
      {token && <>
        <Facts rows={[[ '创建时间', formatDate(token.createdAt) ], [ '更新时间', formatDate(token.updatedAt) ], [ '最近认证', formatDate(token.lastUsedAt) ]]} />
        <div><Button size="sm" disabled={mutation.busy} onClick={() => setConfirmation('reset')}>重置令牌</Button></div>
      </>}
      {mutation.error && <Callout tone="err">{mutation.error}</Callout>}
    </form>
    {confirmation && <ConfirmDialog open danger title={`${confirmation === 'reset' ? '重置' : '删除'}令牌 ${token?.name}`}
      description="当前凭据会立即失效。" confirmText={confirmation === 'reset' ? '重置令牌' : '删除令牌'} pending={mutation.busy}
      onOpenChange={(open) => { if (!open) setConfirmation(undefined); }}
      onConfirm={() => void mutation.execute(async () => {
        if (confirmation === 'reset') { await api.post(`${path}/reset`); changed('令牌已重置。通过「连接与复制」获取新的凭据。'); }
        else { await api.remove(path); changed('令牌已删除。'); }
      })}>{mutation.error && <Callout tone="err">{mutation.error}</Callout>}</ConfirmDialog>}
  </ModalDialog>;
}
