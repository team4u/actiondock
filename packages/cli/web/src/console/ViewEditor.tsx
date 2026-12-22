import { useCallback, useRef, useState } from 'react';
import { Badge, Button, Callout, Card, Checkbox, ConfirmDialog, Field, Input, LoadingState, ModalDialog, MonoId, SearchBox } from '../ui';
import { Facts, FormActions } from '../ui/shared';
import { useApi, type Catalog, type View, type ViewDraft } from './api';
import { matches } from './format';
import { useMutation, useResource } from './use-resource';

interface Props { view?: View; template?: View; managed: boolean; close: () => void; changed: (message: string) => void }

export function ViewEditor(props: Props) {
  if (props.managed) return <ManagedEditor {...props} />;
  const { view, close } = props;
  if (!view) return null;
  return <ModalDialog open fullscreenOnMobile title={view.name} onClose={close}>
    <Facts rows={[
      ['描述', view.description || '无'], ['整包规则', view.packageAllowlist.includes('*') ? '全部包' : view.packageAllowlist.join('、') || '无'],
      ['单独动作', view.actionAllowlist.join('、') || '无'], ['MCP', view.enableMcp ? '允许' : '关闭'],
      ['配置与状态管理', view.enableManagement ? '允许' : '关闭'],
    ]} />
  </ModalDialog>;
}

function ManagedEditor({ view, template, close, changed }: Props) {
  const api = useApi();
  const catalog = useResource(useCallback(() => api.get<Catalog>('/catalog'), [api]));
  const source = view ?? template;
  const [draft, setDraft] = useState<ViewDraft>(() => ({
    name: view?.name ?? '', description: source?.description ?? '', packageAllowlist: source?.packageAllowlist ?? [],
    actionAllowlist: source?.actionAllowlist ?? [], enableMcp: source?.enableMcp ?? true,
    enableManagement: source?.enableManagement ?? false, enabled: source?.enabled !== false,
  }));
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<{ signature: string; actions: { id: string }[] }>();
  const [confirm, setConfirm] = useState(false);
  const mutation = useMutation();
  const form = useRef<HTMLFormElement>(null);
  const path = view ? `/views/${encodeURIComponent(view.id)}` : '/views';
  const payload = { ...draft, name: draft.name.trim(), description: draft.description?.trim() };
  const signature = JSON.stringify(payload);
  const validPreview = preview?.signature === signature ? preview : undefined;
  const allPackages = draft.packageAllowlist.includes('*');
  const groups = new Map<string, { id: string; name?: string; actions: Catalog['actions'] }>();
  for (const pkg of catalog.data?.packages ?? []) groups.set(pkg.id, { ...pkg, actions: [] });
  for (const action of catalog.data?.actions ?? []) {
    const id = action.packageId ?? action.id.slice(0, action.id.lastIndexOf('/'));
    const group = groups.get(id) ?? { id, actions: [] };
    group.actions.push(action);
    groups.set(id, group);
  }
  const knownActions = new Set(catalog.data?.actions.map(({ id }) => id));
  const missingPackages = draft.packageAllowlist.filter((id) => id !== '*' && !groups.has(id));
  const missingActions = draft.actionAllowlist.filter((id) => !knownActions.has(id));
  function patch(update: Partial<ViewDraft>) { setDraft((current) => ({ ...current, ...update })); }
  function setSelection(field: 'packageAllowlist' | 'actionAllowlist', ids: string[], selected: boolean) {
    const affected = new Set(ids);
    setDraft((current) => ({ ...current, [field]: selected ? [...new Set([...current[field], ...ids])] : current[field].filter((id) => !affected.has(id)) }));
  }
  function showPreview() {
    if (!form.current?.reportValidity() || !payload.name) return;
    setPreview(undefined);
    void mutation.execute(async () => {
      const result = await api.post<{ actions: { id: string }[] }>('/preview', payload);
      setPreview({ signature, ...result });
    });
  }
  return <ModalDialog open size="lg" fullscreenOnMobile title={view?.name ?? (template ? '复制角色视图' : '新建角色视图')}
    meta={view && <MonoId value={view.id} />} initialFocus="first-field" closeDisabled={mutation.busy} onClose={close}
    onSubmit={() => form.current?.requestSubmit()}
    footer={<FormActions busy={mutation.busy} cancel={close} submit={() => form.current?.requestSubmit()}
      submitLabel={view ? '保存视图' : '创建视图'} danger={view && <Button size="sm" variant="danger" disabled={mutation.busy || view.tokenCount > 0} onClick={() => setConfirm(true)}>删除视图</Button>} />}>
    <form className="ad-stack" ref={form} onSubmit={(event) => {
      event.preventDefault();
      if (!payload.name) { mutation.setError('请输入视图名称。'); return; }
      void mutation.execute(async () => {
        if (view) await api.put(path, { ...payload, revision: view.revision });
        else await api.post(path, payload);
        changed(view ? '视图已更新。' : '视图已创建。');
      });
    }}>
      <fieldset className="ad-stack ad-fieldset" disabled={mutation.busy}>
        {!view && <Field label="视图名称" required><Input value={draft.name} onChange={(event) => patch({ name: event.target.value })} /></Field>}
        <Field label="描述"><Input value={draft.description} onChange={(event) => patch({ description: event.target.value })} /></Field>
        <div className="ad-row">
          <Checkbox checked={draft.enabled !== false} onChange={(enabled) => patch({ enabled })} label="启用角色" />
          <Checkbox checked={draft.enableMcp} onChange={(enableMcp) => patch({ enableMcp })} label="允许 MCP" />
          <Checkbox checked={draft.enableManagement} onChange={(enableManagement) => patch({ enableManagement })} label="允许配置与状态管理" />
        </div>
        <Card variant="subtle"><section className="ad-tight" aria-label="授权范围">
          <div className="ad-row"><h2 className="ad-section-title">授权范围</h2><span className="ad-spacer" />
            <Checkbox label="授权全部包" checked={allPackages} onChange={(checked) => setSelection('packageAllowlist', ['*'], checked)} />
          </div>
          <div className="ad-small ad-muted">整包规则覆盖包级能力和未来新增动作。单独授权仅覆盖已选动作。</div>
          {allPackages && <Callout>全部包已授权。单独规则将在关闭全部包授权后继续生效。</Callout>}
          {catalog.error && <Callout tone="err">{catalog.error} <Button size="xs" onClick={catalog.refresh}>重新读取</Button></Callout>}
          {catalog.loading && !catalog.data && <LoadingState label="正在读取动作目录…" />}
          {catalog.data && <SearchBox value={query} onChange={setQuery} placeholder="筛选包或动作" />}
          {!!groups.size && <div className="ad-scope-list">{[...groups.values()].map((group) => {
            const shown = matches(query, group.id, group.name) ? group.actions : group.actions.filter((action) => matches(query, action.id, action.description));
            if (!shown.length && !matches(query, group.id, group.name)) return null;
            const selected = group.actions.filter(({ id }) => draft.actionAllowlist.includes(id)).length;
            return <details key={`${group.id}:${Boolean(query.trim())}`} open={Boolean(query.trim()) || expanded.has(group.id)}
              onToggle={(event) => {
                if (query.trim()) return;
                const open = event.currentTarget.open;
                setExpanded((previous) => {
                  if (previous.has(group.id) === open) return previous;
                  const next = new Set(previous);
                  if (open) next.add(group.id); else next.delete(group.id);
                  return next;
                });
              }}>
              <summary>{group.name ?? group.id} <span className="ad-muted ad-small">{group.actions.length} 个动作</span>
                {' '}{draft.packageAllowlist.includes(group.id) ? <Badge tone="accent">整包</Badge> : selected > 0 ? <Badge>已选 {selected}</Badge> : null}</summary>
              <div className="ad-scope-body ad-tight">
                <div className="ad-row">
                  <Checkbox label="整包授权" checked={draft.packageAllowlist.includes(group.id)} onChange={(checked) => setSelection('packageAllowlist', [group.id], checked)} />
                  <Button size="xs" disabled={!shown.length} onClick={() => setSelection('actionAllowlist', shown.map(({ id }) => id), true)}>{query.trim() ? '选中筛选结果' : '选中包内现有动作'}</Button>
                  <Button variant="ghost" size="xs" disabled={!shown.some(({ id }) => draft.actionAllowlist.includes(id))}
                    onClick={() => setSelection('actionAllowlist', shown.map(({ id }) => id), false)}>{query.trim() ? '取消选中筛选结果' : '清除单独授权'}</Button>
                </div>
                {shown.map(({ id, description }) => <Checkbox key={id} checked={draft.actionAllowlist.includes(id)}
                  label={<span className="ad-wrap"><code>{id}</code>{description && <span className="ad-muted ad-small"> · {description}</span>}</span>}
                  onChange={(checked) => setSelection('actionAllowlist', [id], checked)} />)}
              </div>
            </details>;
          })}</div>}
          {!!(missingPackages.length || missingActions.length) && <div className="ad-tight">
            <strong>{catalog.data ? '目录外的既有规则' : '既有规则'}</strong>
            {missingPackages.map((id) => <Checkbox key={id} label={`${id}（整包）`} checked onChange={() => setSelection('packageAllowlist', [id], false)} />)}
            {missingActions.map((id) => <Checkbox key={id} label={id} checked onChange={() => setSelection('actionAllowlist', [id], false)} />)}
          </div>}
        </section></Card>
        <div><Button size="sm" onClick={showPreview}>预览授权</Button></div>
      </fieldset>
      {validPreview && <Card variant="subtle"><div className="ad-tight" aria-live="polite">
        <h2 className="ad-section-title">授权预览</h2>
        <Facts rows={[
          ['角色状态', draft.enabled === false ? '已停用' : '已启用'],
          ['整包规则', allPackages ? '全部包' : draft.packageAllowlist.join('、') || '无'],
          ['MCP', draft.enableMcp && draft.enabled !== false ? '允许' : '关闭'],
          ['配置与状态管理', draft.enableManagement && draft.enabled !== false ? '允许' : '关闭'],
          ['当前目录命中的动作', validPreview.actions.length],
        ]} />
        {validPreview.actions.length > 0 && <ul className="ad-wrap">{validPreview.actions.map(({ id }) => <li key={id}><code>{id}</code></li>)}</ul>}
      </div></Card>}
      {view && view.tokenCount > 0 && <p className="ad-small ad-muted">删除前请先在 <a href="#tokens">访问令牌</a> 中迁移或删除 {view.tokenCount} 枚关联令牌。</p>}
      {mutation.error && <Callout tone="err">{mutation.error}</Callout>}
    </form>
    {confirm && <ConfirmDialog open danger title={`删除角色 ${view?.name}`} description="该角色的授权规则将被删除。"
      onOpenChange={setConfirm} confirmText="删除视图" pending={mutation.busy}
      onConfirm={() => void mutation.execute(async () => { await api.remove(path); changed('视图已删除。'); })}>
      {mutation.error && <Callout tone="err">{mutation.error}</Callout>}
    </ConfirmDialog>}
  </ModalDialog>;
}
