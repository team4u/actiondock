import { useState } from 'react';
import { Button, Callout, Checkbox, Field, ModalDialog, MonoId, Tabs, TabsContent, TabsList, TabsTrigger, Textarea, copyToClipboard } from '../ui';
import { CodePreview } from '../ui/CodePreview';
import { Facts } from '../ui/shared';
import { useApi, type Overview, type Token, type View } from './api';
import { tokenState, tokenStates } from './format';
import { useMutation } from './use-resource';

function snippetsFor(url: string, overview: Overview, view: View | undefined) {
  const profile = `actiondock-${overview.name?.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'remote'}`;
  const envName = `${profile.toUpperCase().replaceAll('-', '_')}_TOKEN`;
  const envReference = '${' + envName + '}';
  const command = `ad profile add ${profile} --server '${url.replaceAll("'", "'\"'\"'")}' --token-env ${envName}`;
  const canMcp = view?.enableMcp === true && overview.mcp;
  const instructions = [
    `请配置访问 ${url} 的 ActionDock Profile ${profile}。`,
    `从进程环境变量 ${envName} 获取令牌。`,
    '配置前检查是否存在同名 Profile。保留已有配置及当前默认 Profile。',
    `初始化 Profile 的命令为 ${command}`,
    `使用 ad profile test ${profile} 验证连接。`,
  ];
  if (overview.rest) instructions.push(`用 ad list --profile ${profile} 查看可用动作，再用 ad describe 查看参数。`);
  else if (canMcp) instructions.push(`用 ad mcp --profile ${profile} 建立 STDIO MCP 连接。`);
  const prompt = instructions.join('\n');
  const snippets: { id: string; label: string; code: string; language?: 'json' }[] = [
    { id: 'profile', label: 'Profile', code: command }, { id: 'prompt', label: '智能体提示词', code: prompt },
  ];
  if (canMcp) snippets.push(
    { id: 'stdio', label: 'STDIO MCP', code: JSON.stringify({ mcpServers: { [profile]: { command: 'ad', args: ['mcp', '--server', url], env: { ACTIONDOCK_TOKEN: envReference } } } }, null, 2), language: 'json' },
    { id: 'http', label: 'HTTP MCP', code: JSON.stringify({ mcpServers: { [profile]: { type: 'http', url: `${url}/mcp`, headers: { Authorization: `Bearer ${envReference}` } } } }, null, 2), language: 'json' },
  );
  return { snippets, prompt, envName, canMcp };
}

export function ConnectionPanel({ token, view, overview, refreshOverview, close }: {
  token: Token; view?: View; overview?: Overview; refreshOverview: () => void; close: () => void;
}) {
  const api = useApi();
  const mutation = useMutation();
  const [message, setMessage] = useState('');
  const [manual, setManual] = useState('');
  const [withPrompt, setWithPrompt] = useState(false);
  const state = tokenState(token, view);
  const config = overview?.publicUrl && state === 'enabled' ? snippetsFor(overview.publicUrl, overview, view) : undefined;

  function reveal(prompt = false) {
    if (state !== 'enabled' || (prompt && !config)) return;
    setManual('');
    setMessage('');
    void mutation.execute(async () => {
      const { token: secret } = await api.post<{ token: string }>(`/tokens/${encodeURIComponent(token.id)}/reveal`, prompt ? { purpose: 'agent-prompt' } : undefined);
      if (typeof secret !== 'string' || !secret) { mutation.setError('服务未返回可复制的令牌。'); return; }
      const content = prompt && config
        ? `${config.prompt}\n\n凭据用于设置 ${config.envName}。请勿在回复、命令参数或日志中重述它。\n${secret}`
        : secret;
      if (await copyToClipboard(content)) setMessage(prompt ? '已复制含令牌的提示词。' : '已复制长期令牌。');
      else setManual(content);
    });
  }
  return <ModalDialog open fullscreenOnMobile title={`连接与复制 · ${token.name}`} meta={<MonoId value={token.id} />} closeDisabled={mutation.busy} onClose={close}>
    <div className="ad-stack">
      <Facts rows={[[ '角色视图', view?.name ?? '角色不可用' ], [ '令牌状态', tokenStates[state] ], [ '连接地址', overview?.publicUrl ? <code>{overview.publicUrl}</code> : '未配置' ]]} />
      {state !== 'enabled' ? <Callout tone="warn">{tokenStates[state]}，恢复可用后可生成接入配置。</Callout> : !config ?
        <Callout tone="warn">请在 <a href="#settings">服务设置</a> 中填写客户端可访问的地址。<Button size="xs" variant="ghost" onClick={refreshOverview}>刷新服务信息</Button></Callout> :
        <>
          <p className="ad-muted ad-small ad-wrap">将令牌注入客户端的 <code>{config.envName}</code> 环境变量。{config.canMcp ? 'MCP 配置中的变量引用语法以客户端为准。' : '当前服务或角色未启用 MCP。'}</p>
          <Tabs defaultValue="profile" variant="underline">
            <TabsList aria-label="接入方式" scrollable>{config.snippets.map((item) => <TabsTrigger key={item.id} value={item.id}>{item.label}</TabsTrigger>)}</TabsList>
            {config.snippets.map((item) => <TabsContent key={item.id} value={item.id}><CodePreview code={item.code} language={item.language} /></TabsContent>)}
          </Tabs>
        </>}
      {state === 'enabled' && <div className="ad-tight">
        <div><Button size="sm" variant="primary" pending={mutation.busy} onClick={() => reveal()}>复制长期令牌</Button></div>
        {config && <Checkbox label="在智能体提示词中包含长期令牌" checked={withPrompt} onChange={setWithPrompt} disabled={mutation.busy} />}
        {config && withPrompt && <><Callout tone="warn">对话记录和剪贴板可能保留明文。请通过可信渠道分发。</Callout>
          <div><Button size="sm" disabled={mutation.busy} onClick={() => reveal(true)}>复制含令牌的提示词</Button></div></>}
      </div>}
      {mutation.error && <Callout tone="err">{mutation.error}</Callout>}
      {message && <Callout tone="ok">{message}</Callout>}
      {manual && <Field label="接入凭据" hint="剪贴板不可用，请选中文本手动复制。">
        <Textarea value={manual} readOnly mono autoComplete="off" spellCheck={false} rows={4} />
      </Field>}
    </div>
  </ModalDialog>;
}
