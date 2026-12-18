import { useCallback, useState, type ReactNode } from 'react';
import { Button, Callout, Card, Field, Input, LoadingState, Screen } from '../ui';
import { useApi, type Settings } from './api';
import { useMutation, useResource } from './use-resource';

export default function SettingsPage({ changed, topbarEnd }: { changed: () => void; topbarEnd: ReactNode }) {
  const api = useApi();
  const settings = useResource(useCallback(() => api.get<Settings>('/settings'), [api]));
  return <Screen topbar title="服务设置" icon="settings" topbarEnd={topbarEnd}>
    {settings.error && <Callout tone="err">{settings.error} <Button size="xs" onClick={settings.refresh}>重新读取</Button></Callout>}
    {!settings.data && settings.loading && <LoadingState />}
    {settings.data && <SettingsForm initial={settings.data} changed={changed} />}
  </Screen>;
}

function SettingsForm({ initial, changed }: { initial: Settings; changed: () => void }) {
  const api = useApi();
  const mutation = useMutation();
  const [saved, setSaved] = useState(initial);
  const [message, setMessage] = useState('');
  const [url, setUrl] = useState(initial.publicUrlFromLaunch ?? initial.publicUrl ?? '');
  const [retention, setRetention] = useState(initial.auditRetentionDays?.toString() ?? '');
  const dirty = url.trim() !== (saved.publicUrlFromLaunch ?? saved.publicUrl ?? '') || retention !== (saved.auditRetentionDays?.toString() ?? '');
  return <Card variant="subtle" className="ad-settings"><form className="ad-stack" onSubmit={(event) => {
    event.preventDefault();
    if (!dirty) return;
    setMessage('');
    void mutation.execute(async () => {
      const next = await api.put<Settings>('/settings', {
        ...(!saved.publicUrlFromLaunch && { publicUrl: url.trim() || null }),
        auditRetentionDays: retention === '' ? null : Number(retention),
      });
      setSaved(next);
      setUrl(next.publicUrlFromLaunch ?? next.publicUrl ?? '');
      setRetention(next.auditRetentionDays?.toString() ?? '');
      setMessage('服务设置已保存。');
      changed();
    });
  }}>
    <Field label="对外连接地址" hint={saved.publicUrlFromLaunch ? '地址由服务启动参数指定。' : '用于生成 Profile、MCP 和智能体接入配置。'}>
      <Input value={url} onChange={(event) => setUrl(event.target.value)} type="url" placeholder="https://actiondock.example.com" readOnly={!!saved.publicUrlFromLaunch} disabled={mutation.busy} />
    </Field>
    <Field label="操作审计保留天数" hint="最多保留最近 10,000 条。留空时仅按条数清理。">
      <Input value={retention} onChange={(event) => setRetention(event.target.value)} type="number" min={1} max={3650} step={1} disabled={mutation.busy} />
    </Field>
    {mutation.error && <Callout tone="err">{mutation.error}</Callout>}
    {message && !dirty && <Callout tone="ok">{message}</Callout>}
    <div className="ad-row ad-end"><Button size="sm" type="submit" variant="primary" disabled={!dirty} pending={mutation.busy}>保存服务设置</Button></div>
  </form></Card>;
}
