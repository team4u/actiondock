import { useCallback, useState, type ReactNode } from 'react';
import { Badge, Button, Callout, EmptyState, List, ListRow, LoadingState, Screen, ScreenToolbar, SearchBox } from '../ui';
import { SelectValue } from '../ui/shared';
import { useApi, type View } from './api';
import { matches } from './format';
import { ViewEditor } from './ViewEditor';
import { ViewImport } from './ViewImport';
import { useResource } from './use-resource';

export function scopeSummary(view: Pick<View, 'packageAllowlist' | 'actionAllowlist'>) {
  const packages = view.packageAllowlist.includes('*') ? '全部包' : `${view.packageAllowlist.length} 个整包`;
  return `${packages} · ${view.actionAllowlist.length} 个单独动作`;
}

export function capabilitySummary(view: Pick<View, 'enableMcp' | 'enableManagement'>) {
  return [view.enableMcp ? 'MCP' : '', view.enableManagement ? '配置与状态管理' : ''].filter(Boolean).join('、') || '无附加能力';
}

export default function ViewsPage({ managed, topbarEnd }: { managed: boolean; topbarEnd: ReactNode }) {
  const api = useApi();
  const views = useResource(useCallback(() => api.get<View[]>('/views'), [api]));
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [editor, setEditor] = useState<{ view?: View; template?: View }>();
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState('');
  const visible = views.data?.filter((view) => matches(query, view.name, view.description, view.id) &&
    (!status || (view.enabled !== false) === (status === 'enabled'))) ?? [];
  function changed(message: string) {
    setEditor(undefined);
    setImporting(false);
    setNotice(message);
    void views.refresh();
  }
  return <Screen topbar title="角色视图" icon="shield" topbarEnd={topbarEnd}
    actions={<div className="ad-row">
      <Button size="sm" pending={views.loading} onClick={views.refresh}>刷新</Button>
      {managed && <><Button size="sm" onClick={() => setImporting(true)}>导入视图</Button>
        <Button size="sm" variant="primary" onClick={() => setEditor({})}>新建视图</Button></>}
    </div>}
    toolbar={<ScreenToolbar label="角色筛选" actions={<SearchBox variant="toolbar" size="sm" value={query} onChange={setQuery} placeholder="搜索角色视图" />}>
      <SelectValue value={status} onChange={setStatus} size="sm" label="角色状态" options={[
        { value: '', label: '全部状态' }, { value: 'enabled', label: '已启用' }, { value: 'disabled', label: '已停用' },
      ]} />
    </ScreenToolbar>}>
    {views.error && <Callout tone="err">{views.error}</Callout>}
    {notice && <Callout tone="ok">{notice}</Callout>}
    {views.loading && !views.data && <LoadingState />}
    {!views.loading && !views.error && !visible.length && <EmptyState compact title={views.data?.length ? '没有符合条件的角色' : '还没有角色视图'} />}
    {!!visible.length && <List label="角色视图">
      {visible.map((view) => <ListRow key={view.id} title={view.name} description={view.description}
        meta={scopeSummary(view)} trailing={<div className="ad-row ad-facts"><span>{capabilitySummary(view)}</span><Badge>{view.tokenCount} 枚令牌</Badge></div>}
        status={<Badge tone={view.enabled !== false ? 'ok' : 'neutral'}>{view.enabled !== false ? '已启用' : '已停用'}</Badge>}
        onSelect={() => setEditor({ view })}
        actions={managed ? <Button variant="ghost" size="xs" onClick={() => setEditor({ template: view })}>复制视图</Button> : undefined} />)}
    </List>}
    {editor && <ViewEditor {...editor} managed={managed} close={() => setEditor(undefined)} changed={changed} />}
    {importing && <ViewImport close={() => setImporting(false)} changed={changed} />}
  </Screen>;
}
