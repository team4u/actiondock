import type { ReactNode } from 'react';
import { Badge, Button, Callout, Card, LoadingState, Screen, ScreenSection } from '../ui';
import { Facts } from '../ui/shared';
import type { Overview } from './api';
import type { useResource } from './use-resource';

const modes: Record<string, string> = { managed: '受管服务', shared: '本机共享服务', declarative: '声明式服务' };

export function OverviewPage({ overview, topbarEnd }: { overview: ReturnType<typeof useResource<Overview>>; topbarEnd: ReactNode }) {
  const data = overview.data;
  const stats = data && [
    ['运行时间', `${data.uptime} 秒`], ['活跃任务', data.activeRuns], ['活跃请求', data.activeRequests],
    ['活跃事件流', data.activeStreams], ['有状态 MCP 会话', data.mcpSessions],
  ];
  return <Screen topbar title="服务概览" icon="gauge" topbarEnd={topbarEnd}
    actions={<Button size="sm" pending={overview.loading} onClick={() => void overview.refresh()}>刷新概览</Button>}>
    {overview.error && <Callout tone="err">{overview.error}</Callout>}
    {!data && overview.loading && <LoadingState />}
    {data && <>
      <ScreenSection title="服务信息">
        <Card variant="subtle"><Facts rows={[
          ['服务', data.name ?? 'ActionDock'], ['运行模式', modes[data.mode] ?? data.mode],
          ['连接地址', data.publicUrl ? <code>{data.publicUrl}</code> : '未配置'], ['版本', <code>{data.version}</code>],
          ['服务入口', <div className="ad-row">{[['MCP', data.mcp], ['REST API', data.rest]].map(([name, enabled]) =>
            <Badge key={String(name)} tone={enabled ? 'ok' : 'neutral'}>{name} · {enabled ? '已启用' : '已停用'}</Badge>)}</div>],
        ]} /></Card>
      </ScreenSection>
      <ScreenSection title="运行状态"><div className="ad-overview-stats">
        {[[ '可用包', data.packages ], [ '可用动作', data.actions ], ...stats!].map(([label, value]) =>
          <Card key={label} variant="subtle"><div className="ad-muted">{label}</div><div className="ad-stat tabular-nums">{value}</div></Card>)}
      </div></ScreenSection>
    </>}
  </Screen>;
}
