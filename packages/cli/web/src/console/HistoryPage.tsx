import { useCallback, useState, type FormEvent, type ReactNode } from 'react';
import { Badge, Button, Callout, Checkbox, EmptyState, Input, List, ListRow, LoadingState, ModalDialog, MonoId, Screen, ScreenToolbar, SearchBox, Tabs, TabsContent, TabsList, TabsTrigger } from '../ui';
import { JsonPreview } from '../ui/CodePreview';
import { Facts, SelectValue } from '../ui/shared';
import { useApi, type Audit, type Page, type Run, type RunDetail, type Session, type Token, type View } from './api';
import { formatDate } from './format';
import { useResource } from './use-resource';

const limit = 25;
const runStatuses: Record<string, string> = {
  running: '运行中', success: '成功', failed: '失败', cancelled: '已取消', timed_out: '超时', interrupted: '已中断',
};
const operations: Record<string, string> = {
  'console.login': '登录控制台', 'console.logout': '退出控制台', 'view.create': '创建角色', 'view.import': '导入角色',
  'view.update': '修改角色', 'view.delete': '删除角色', 'token.create': '创建令牌', 'token.update': '调整令牌',
  'token.delete': '删除令牌', 'token.reset': '重置令牌', 'token.reveal': '读取令牌明文', 'token.exportPrompt': '为提示词读取令牌明文',
  'settings.update': '更新服务设置',
};
const auditResults: Record<string, string> = { success: '成功', denied: '已拒绝', failure: '失败' };
const actorKinds = { 'local-admin': '本机管理员', 'remote-admin': '远程管理员' };

type Filter = { offset: number; params: URLSearchParams };

function selectOptions(all: string, labels: Record<string, string>) {
  return [{ value: '', label: all }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))];
}

function useHistory<T>(route: 'runs' | 'audit') {
  const api = useApi();
  const [filter, setFilter] = useState<Filter>(() => ({ offset: 0, params: new URLSearchParams() }));
  const records = useResource(useCallback(async () => {
    const params = new URLSearchParams(filter.params);
    params.set('limit', String(limit));
    params.set('offset', String(filter.offset));
    return { page: await api.get<Page<T>>(`/${route}?${params}`), applied: filter };
  }, [api, filter, route]));
  return {
    ...records,
    apply: (params: URLSearchParams) => setFilter({ params, offset: 0 }),
    move: (offset: number) => setFilter({ offset, params: filter.params }),
  };
}

function dateRange(since: string, until: string, params: URLSearchParams) {
  if (since && until && since > until) return false;
  if (since) params.set('since', new Date(since).toISOString());
  if (until) params.set('until', new Date(until).toISOString());
  return true;
}

function TimeFilter({ since, until, onSince, onUntil }: { since: string; until: string; onSince: (value: string) => void; onUntil: (value: string) => void }) {
  return <div className="ad-row ad-time-filter" role="group" aria-label="时间范围">
    <label className="ad-row ad-small"><span>从</span><Input size="sm" type="datetime-local" aria-label="开始时间" value={since} onChange={(event) => onSince(event.target.value)} /></label>
    <label className="ad-row ad-small"><span>到</span><Input size="sm" type="datetime-local" aria-label="结束时间" value={until} onChange={(event) => onUntil(event.target.value)} /></label>
  </div>;
}

function Pager({ page, move, loading, offset }: { page?: Page<unknown>; move: (offset: number) => void; loading: boolean; offset: number }) {
  if (!page?.items.length && offset === 0) return null;
  return <div className="ad-row ad-page-controls" aria-label="分页">
    <span className="ad-muted ad-small">第 {Math.floor(offset / limit) + 1} 页</span>
    <Button size="sm" disabled={loading || offset === 0} onClick={() => move(Math.max(0, offset - limit))}>上一页</Button>
    <Button size="sm" disabled={loading || !page?.hasMore} onClick={() => move(offset + limit)}>下一页</Button>
  </div>;
}

export default function HistoryPage({ route, session, topbarEnd }: { route: 'runs' | 'audit'; session: Session; topbarEnd: ReactNode }) {
  return route === 'audit' ? <AuditPage topbarEnd={topbarEnd} /> : <RunsPage session={session} topbarEnd={topbarEnd} />;
}

function runSource(run: Run, tokens?: Map<string, Token>) {
  const origin = run.origin;
  if (!origin) return { name: '来源未记录', context: '' };
  const channel = origin.channel === 'mcp' ? 'MCP' : 'REST API';
  const current = origin.tokenId && tokens?.get(origin.tokenId)?.name;
  return {
    name: origin.tokenName || (current ? `${current}（当前名称）` : origin.tokenId ? '令牌名称未记录' : origin.authenticated ? '身份未记录' : '匿名请求'),
    context: `${origin.viewName} · ${channel}`,
  };
}

function RunStatus({ status }: { status: string }) {
  return <Badge tone={status === 'success' ? 'ok' : status === 'running' ? 'accent' : status === 'failed' ? 'err' : 'neutral'}>{runStatuses[status] ?? status}</Badge>;
}

function RunsPage({ session, topbarEnd }: { session: Session; topbarEnd: ReactNode }) {
  const api = useApi();
  const managed = session.managed;
  const history = useHistory<Run>('runs');
  const views = useResource(useCallback(() => api.get<View[]>('/views'), [api]));
  const tokens = useResource(useCallback(() => managed ? api.get<Token[]>('/tokens') : Promise.resolve([]), [api, managed]));
  const tokenById = new Map(tokens.data?.map((token) => [token.id, token]));
  const [view, setView] = useState('');
  const [tokenId, setToken] = useState('');
  const [status, setStatus] = useState('');
  const [action, setAction] = useState('');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [includeUnowned, setIncludeUnowned] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Run>();
  const page = history.data?.page;
  const actualScope = history.data?.applied.params.get('includeUnowned') === 'true';
  const scopes = new Set([...(views.data ?? []).map(({ name }) => name), ...(page?.items.flatMap(({ origin }) => origin ? [origin.viewName] : []) ?? [])]);
  if (!managed) scopes.add('default');
  if (view) scopes.add(view);
  const historicalTokens = new Map(page?.items.flatMap(({ origin }) => origin?.tokenId ? [[origin.tokenId, origin.tokenName] as const] : []) ?? []);
  if (tokenId && !historicalTokens.has(tokenId)) historicalTokens.set(tokenId, undefined);
  const tokenOptions = [{ value: '', label: '全部令牌' }, ...(tokens.data?.map(({ id, name }) => ({ value: id, label: name })) ?? [])];
  for (const [id, name] of historicalTokens) {
    if (!tokenById.has(id)) tokenOptions.push({ value: id, label: name ? `${name} · 历史记录` : `名称未记录 · ${id.slice(0, 8)}` });
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const params = new URLSearchParams();
    if (view) params.set('view', view);
    if (tokenId) params.set('tokenId', tokenId);
    if (status) params.set('status', status);
    if (action.trim()) params.set('actionId', action.trim());
    if (managed && session.local && includeUnowned && !tokenId) params.set('includeUnowned', 'true');
    if (!dateRange(since, until, params)) { setError('开始时间必须早于或等于结束时间。'); return; }
    setError('');
    history.apply(params);
  }

  return <Screen topbar title="运行记录" icon="history" topbarEnd={topbarEnd}
    actions={<Button size="sm" pending={history.loading} onClick={history.refresh}>刷新记录</Button>}
    toolbar={<form className="ad-filter-form" onSubmit={apply}><ScreenToolbar label="运行筛选"
      actions={<div className="ad-row ad-search-apply"><SearchBox variant="toolbar" size="sm" value={action} onChange={setAction} placeholder="按动作 ID 查询" />
        <Button size="sm" type="submit" disabled={history.loading}>应用筛选</Button></div>}>
      <SelectValue size="sm" value={view} onChange={setView} label="调用时的角色" options={[{ value: '', label: '全部角色' }, ...[...scopes].sort().map((name) => ({ value: name, label: name }))]} />
      {managed && <SelectValue size="sm" value={tokenId} onChange={(value) => { setToken(value); if (value) setIncludeUnowned(false); }} label="调用令牌" options={tokenOptions} />}
      <SelectValue size="sm" value={status} onChange={setStatus} label="运行状态" options={selectOptions('全部状态', runStatuses)} />
      <TimeFilter since={since} until={until} onSince={setSince} onUntil={setUntil} />
      {managed && session.local && <Checkbox label="包含未归属记录" checked={includeUnowned} disabled={!!tokenId} onChange={setIncludeUnowned} />}
    </ScreenToolbar></form>}>
    {(error || history.error) && <Callout tone="err">{error || history.error}</Callout>}
    {(views.error || tokens.error) && <Callout tone="warn">筛选选项读取失败。{views.error || tokens.error}</Callout>}
    {!page && history.loading && <LoadingState />}
    {page && !page.items.length && <EmptyState compact title="没有符合条件的运行记录" />}
    {!!page?.items.length && <List label="运行记录">
      {page.items.map((run) => {
        const source = runSource(run, tokenById);
        return <ListRow key={run.id} title={`${run.packageId}/${run.actionId}`} description={`${source.name}${source.context ? ` · ${source.context}` : ''}`}
          trailing={<span className="ad-facts tabular-nums">{formatDate(run.startedAt)}{run.durationMs === undefined ? '' : ` · ${run.durationMs} 毫秒`}</span>}
          status={<RunStatus status={run.status} />} onSelect={() => setSelected(run)} />;
      })}
    </List>}
    <Pager page={page} loading={history.loading} offset={history.data?.applied.offset ?? 0} move={history.move} />
    {selected && <RunDialog key={selected.id} run={selected} tokens={tokenById} unowned={actualScope} close={() => setSelected(undefined)} />}
  </Screen>;
}

function RunDialog({ run, unowned, tokens, close }: { run: Run; unowned: boolean; tokens: Map<string, Token>; close: () => void }) {
  const api = useApi();
  const details = useResource(useCallback(() => api.get<RunDetail>(`/runs/${encodeURIComponent(run.id)}${unowned ? '?includeUnowned=true' : ''}`), [api, run.id, unowned]));
  const record = details.data ?? run;
  const source = runSource(record, tokens);
  const detail = details.data;
  return <ModalDialog open size="lg" fullscreenOnMobile title={`${record.packageId}/${record.actionId}`} titleExtra={<RunStatus status={record.status} />}
    meta={<MonoId value={record.id} />} onClose={close}>
    <div className="ad-stack">
      <Facts rows={[
        ['调用令牌', source.name], ['调用来源', source.context || '未记录'],
        ['开始时间', formatDate(record.startedAt)], ['耗时', record.durationMs === undefined ? '未记录' : `${record.durationMs} 毫秒`],
        ...(record.origin?.tokenId ? [['令牌 ID', <MonoId value={record.origin.tokenId} />] as const] : []),
        ...(detail?.finishedAt ? [['结束时间', formatDate(detail.finishedAt)] as const] : []),
        ...(detail?.requestId ? [['请求 ID', <MonoId value={detail.requestId} />] as const] : []),
        ...(detail?.parentRunId ? [['父级运行', <MonoId value={detail.parentRunId} />] as const] : []),
      ]} />
      <div><Button size="sm" pending={details.loading} onClick={details.refresh}>刷新详情</Button></div>
      {details.error && <Callout tone="err">{details.error}</Callout>}
      {details.loading && !detail && <LoadingState label="正在读取运行详情…" />}
      {detail && <Tabs defaultValue="result" variant="underline">
        <TabsList aria-label="运行详情"><TabsTrigger value="result">{detail.error !== undefined ? '错误' : '输出结果'}</TabsTrigger><TabsTrigger value="input">输入参数</TabsTrigger></TabsList>
        <TabsContent value="result"><JsonPreview value={detail.error !== undefined ? detail.error : detail.output} /></TabsContent>
        <TabsContent value="input"><JsonPreview value={detail.input} /></TabsContent>
      </Tabs>}
    </div>
  </ModalDialog>;
}

function auditObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function auditTarget(entry: Audit) {
  if (entry.target === 'console') return '控制台';
  if (entry.operation === 'settings.update') return '服务设置';
  const detail = auditObject(entry.detail);
  const name = auditObject(detail?.after)?.name ?? detail?.name;
  if (typeof name === 'string' && name) return name;
  return entry.target ? '目标名称未记录' : '无目标';
}

function auditSummary(entry: Audit) {
  const detail = auditObject(entry.detail);
  const before = auditObject(detail?.before);
  const after = auditObject(detail?.after);
  if (!before || !after) return undefined;
  const changes: string[] = [];
  if (typeof before.name === 'string' && typeof after.name === 'string' && before.name !== after.name) changes.push(`名称 ${before.name} → ${after.name}`);
  if (typeof after.enabled === 'boolean' && before.enabled !== after.enabled) changes.push(after.enabled ? '启用' : '停用');
  if (before.viewId !== after.viewId) changes.push('更换角色');
  if (before.expiresAt !== after.expiresAt) changes.push('调整有效期');
  if (before.enableMcp !== after.enableMcp || before.enableManagement !== after.enableManagement) changes.push('调整服务能力');
  if (JSON.stringify(before.packageAllowlist) !== JSON.stringify(after.packageAllowlist) || JSON.stringify(before.actionAllowlist) !== JSON.stringify(after.actionAllowlist)) changes.push('调整授权范围');
  if (before.description !== after.description) changes.push('修改描述');
  return changes.join('、') || undefined;
}

function AuditPage({ topbarEnd }: { topbarEnd: ReactNode }) {
  const history = useHistory<Audit>('audit');
  const [operation, setOperation] = useState('');
  const [actor, setActor] = useState('');
  const [result, setResult] = useState('');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Audit>();
  const [target, setTarget] = useState<{ id: string; label: string }>();
  const [sessionId, setSessionId] = useState('');
  const page = history.data?.page;

  function apply(event?: FormEvent<HTMLFormElement>, nextTarget = target, nextSessionId = sessionId) {
    event?.preventDefault();
    const params = new URLSearchParams();
    if (operation) params.set('operation', operation);
    if (actor) params.set('actorKind', actor);
    if (result) params.set('result', result);
    if (nextTarget?.id) params.set('target', nextTarget.id);
    if (nextSessionId) params.set('sessionId', nextSessionId);
    if (!dateRange(since, until, params)) { setError('开始时间必须早于或等于结束时间。'); return; }
    setError('');
    history.apply(params);
  }

  return <Screen topbar title="操作审计" icon="list" topbarEnd={topbarEnd}
    actions={<Button size="sm" pending={history.loading} onClick={history.refresh}>刷新记录</Button>}
    toolbar={<form className="ad-filter-form" onSubmit={apply}><ScreenToolbar label="审计筛选" actions={<Button size="sm" type="submit" disabled={history.loading}>应用筛选</Button>}>
      <SelectValue size="sm" value={operation} onChange={setOperation} label="操作类型" options={selectOptions('全部操作', operations)} />
      <SelectValue size="sm" value={actor} onChange={setActor} label="操作者" options={selectOptions('全部操作者', actorKinds)} />
      <SelectValue size="sm" value={result} onChange={setResult} label="操作结果" options={selectOptions('全部结果', auditResults)} />
      <TimeFilter since={since} until={until} onSince={setSince} onUntil={setUntil} />
      {target && <Button size="sm" onClick={() => { setTarget(undefined); apply(undefined, { id: '', label: '' }); }}>清除目标筛选 · {target.label}</Button>}
      {sessionId && <Button size="sm" onClick={() => { setSessionId(''); apply(undefined, target, ''); }}>清除会话筛选</Button>}
    </ScreenToolbar></form>}>
    {(error || history.error) && <Callout tone="err">{error || history.error}</Callout>}
    {!page && history.loading && <LoadingState />}
    {page && !page.items.length && <EmptyState compact title="没有符合条件的审计记录" />}
    {!!page?.items.length && <List label="操作审计">
      {page.items.map((entry) => {
        const summary = auditSummary(entry);
        return <ListRow key={entry.id} title={`${operations[entry.operation] ?? entry.operation} · ${auditTarget(entry)}`}
          description={[entry.actor ? actorKinds[entry.actor.kind] : '操作者未记录', summary].filter(Boolean).join(' · ')}
          trailing={<span className="ad-facts tabular-nums">{formatDate(entry.at)}</span>}
          status={<Badge tone={entry.result === 'success' ? 'ok' : 'warn'}>{auditResults[entry.result] ?? entry.result}</Badge>}
          onSelect={() => setSelected(entry)} />;
      })}
    </List>}
    <Pager page={page} loading={history.loading} offset={history.data?.applied.offset ?? 0} move={history.move} />
    {selected && <ModalDialog open size="lg" fullscreenOnMobile title={operations[selected.operation] ?? selected.operation} onClose={() => setSelected(undefined)}>
      <div className="ad-stack">
        <Facts rows={[
          ['操作时间', formatDate(selected.at)], ['操作者', selected.actor ? actorKinds[selected.actor.kind] : '未记录'],
          ...(selected.actor ? [['会话 ID', <MonoId value={selected.actor.sessionId} />] as const] : []),
          ['目标', auditTarget(selected)], ['结果', auditResults[selected.result] ?? selected.result],
          ...(selected.target && selected.target !== 'console' ? [['目标 ID', <MonoId value={selected.target} />] as const] : []),
        ]} />
        <div className="ad-row">
          {selected.target && <Button size="sm" onClick={() => {
            const next = { id: selected.target, label: auditTarget(selected) };
            setTarget(next); setSelected(undefined); apply(undefined, next);
          }}>仅看此目标</Button>}
          {selected.actor && <Button size="sm" onClick={() => {
            const next = selected.actor!.sessionId;
            setSessionId(next); setSelected(undefined); apply(undefined, target, next);
          }}>仅看此会话</Button>}
        </div>
        <section className="ad-tight"><h2 className="ad-section-title">变更详情</h2><JsonPreview value={selected.detail} /></section>
      </div>
    </ModalDialog>}
  </Screen>;
}
