import { useCallback, useState, type ReactNode } from 'react';
import { Badge, Button, Callout, Checkbox, EmptyState, List, ListRow, LoadingState, Screen, ScreenToolbar, SearchBox } from '../ui';
import { SelectValue } from '../ui/shared';
import { useApi, type Overview, type Token, type View } from './api';
import { formatDate, matches, tokenState, tokenStates } from './format';
import { ConnectionPanel } from './ConnectionPanel';
import { TokenEditor } from './TokenEditor';
import { useResource } from './use-resource';

export default function TokensPage({ overview, refreshOverview, topbarEnd }: { overview?: Overview; refreshOverview: () => void; topbarEnd: ReactNode }) {
  const api = useApi();
  const records = useResource(useCallback(async () => {
    const [tokens, views] = await Promise.all([api.get<Token[]>('/tokens'), api.get<View[]>('/views')]);
    return { tokens, views };
  }, [api]));
  const [query, setQuery] = useState('');
  const [viewFilter, setViewFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editor, setEditor] = useState<{ type: 'create' | 'edit' | 'batch'; token?: Token }>();
  const [connection, setConnection] = useState<Token>();
  const [notice, setNotice] = useState('');
  const views = records.data?.views ?? [];
  const viewById = new Map(views.map((view) => [view.id, view]));
  const visible = records.data?.tokens.filter((token) => {
    const role = viewById.get(token.viewId);
    return matches(query, token.name, role?.name, token.id) && (!viewFilter || viewFilter === token.viewId) &&
      (!statusFilter || statusFilter === tokenState(token, role));
  }) ?? [];
  const selectedIds = records.data?.tokens.filter(({ id }) => selected.has(id)).map(({ id }) => id) ?? [];
  const allSelected = visible.length > 0 && visible.every(({ id }) => selected.has(id));
  function select(ids: string[], checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) { if (checked) next.add(id); else next.delete(id); }
      return next;
    });
  }
  function changed(message: string) {
    if (editor?.type === 'batch') setSelected(new Set());
    setEditor(undefined);
    setNotice(message);
    void records.refresh();
  }
  return <Screen topbar title="访问令牌" icon="key" topbarEnd={topbarEnd}
    actions={<div className="ad-row">
      <Button size="sm" pending={records.loading} onClick={records.refresh}>刷新</Button>
      <Button size="sm" variant="primary" disabled={!views.length || records.loading} onClick={() => setEditor({ type: 'create' })}>创建令牌</Button>
    </div>}
    toolbar={<ScreenToolbar label="令牌筛选" actions={<SearchBox variant="toolbar" size="sm" value={query} onChange={setQuery} placeholder="搜索令牌名称或角色" />}>
      <SelectValue label="角色视图" size="sm" value={viewFilter} onChange={setViewFilter} options={[
        { value: '', label: '全部角色' }, ...views.map(({ id, name }) => ({ value: id, label: name })),
      ]} />
      <SelectValue label="令牌状态" size="sm" value={statusFilter} onChange={setStatusFilter} options={[
        { value: '', label: '全部状态' }, ...Object.entries(tokenStates).map(([value, label]) => ({ value, label })),
      ]} />
    </ScreenToolbar>}>
    {records.error && <Callout tone="err">{records.error}</Callout>}
    {notice && <Callout tone="ok">{notice}</Callout>}
    {records.loading && !records.data && <LoadingState />}
    {!records.loading && !records.error && !visible.length && <EmptyState compact title={records.data?.tokens.length ? '没有符合条件的令牌' : '还没有访问令牌'}
      action={!views.length && <a href="#views">先创建角色视图</a>} />}
    {(visible.length > 0 || selectedIds.length > 0) && <div className="ad-row">
      <Checkbox checked={allSelected} disabled={!visible.length} indeterminate={!allSelected && visible.some(({ id }) => selected.has(id))}
        onChange={(checked) => select(visible.map(({ id }) => id), checked)} label="选择筛选结果" />
      {selectedIds.length > 0 && <>
        <span className="ad-muted">已选择 {selectedIds.length} 枚令牌</span>
        <Button size="sm" onClick={() => setEditor({ type: 'batch' })}>批量调整</Button>
        <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>清除选择</Button>
      </>}
    </div>}
    {!!visible.length && <List label="访问令牌">
      {visible.map((token) => {
        const view = viewById.get(token.viewId);
        const state = tokenState(token, view);
        return <ListRow key={token.id} title={token.name} meta={view?.name ?? '角色不可用'}
          description={token.expiresAt ? `到期 ${formatDate(token.expiresAt)}` : '长期有效'}
          trailing={<div className="ad-row ad-facts"><span>最近认证 {formatDate(token.lastUsedAt)}</span>
            <Checkbox aria-label={`选择令牌 ${token.name}`} checked={selected.has(token.id)} onChange={(checked) => select([token.id], checked)} />
          </div>}
          status={<Badge tone={state === 'enabled' ? 'ok' : state === 'disabled' ? 'neutral' : 'warn'}>{tokenStates[state]}</Badge>}
          onSelect={() => setEditor({ type: 'edit', token })}
          actions={<Button size="xs" variant="ghost" onClick={() => setConnection(token)}>连接与复制</Button>} />;
      })}
    </List>}
    {editor && <TokenEditor {...editor} views={views} ids={selectedIds} close={() => setEditor(undefined)} changed={changed} />}
    {connection && <ConnectionPanel token={connection} view={viewById.get(connection.viewId)} overview={overview} refreshOverview={refreshOverview} close={() => setConnection(undefined)} />}
  </Screen>;
}
